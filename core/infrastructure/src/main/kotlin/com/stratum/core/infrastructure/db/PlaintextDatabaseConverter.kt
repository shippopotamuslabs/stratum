package com.stratum.core.infrastructure.db

import java.io.File
import net.zetetic.database.sqlcipher.SQLiteDatabase

/** Suffix of the temporary encrypted copy written next to the plaintext original. */
internal const val ENCRYPTED_TEMP_SUFFIX = ".encryption-temp"

/** Suffix of the plaintext original held aside while the encrypted copy swaps in. */
internal const val PLAINTEXT_PREVIOUS_SUFFIX = ".plaintext-previous"

/**
 * Converts a plaintext SQLite database file into a SQLCipher-encrypted one, in
 * place (STR-351). Implementations must leave the original file untouched on
 * failure: the caller falls back to opening it unencrypted and retries on a
 * later launch.
 */
fun interface PlaintextDatabaseConverter {
    fun convert(databaseFile: File, passphrase: ByteArray)
}

/**
 * SQLCipher implementation: opens the plaintext file, exports its full contents
 * into an encrypted sibling via `sqlcipher_export`, verifies the copy (opens
 * under the passphrase, same `user_version`, non-empty schema), then swaps it
 * into place. The swap holds the plaintext file under [PLAINTEXT_PREVIOUS_SUFFIX]
 * until the encrypted file is in position, so an interruption mid-swap is
 * recoverable by [EncryptedDatabasePreparer] on the next launch.
 */
class SqlCipherPlaintextConverter : PlaintextDatabaseConverter {
    override fun convert(databaseFile: File, passphrase: ByteArray) {
        val directory =
            databaseFile.parentFile
                ?: error("database file has no parent directory: $databaseFile")
        val encryptedFile = File(directory, databaseFile.name + ENCRYPTED_TEMP_SUFFIX)
        val previousFile = File(directory, databaseFile.name + PLAINTEXT_PREVIOUS_SUFFIX)
        encryptedFile.delete()
        val source =
            SQLiteDatabase.openDatabase(
                databaseFile.absolutePath,
                "",
                null,
                SQLiteDatabase.OPEN_READWRITE,
                null,
            )
        try {
            val sourceVersion = source.version
            val passphraseText = String(passphrase, Charsets.UTF_8)
            source.execSQL(
                "ATTACH DATABASE '${sqlLiteral(encryptedFile.absolutePath)}' " +
                    "AS encrypted KEY '${sqlLiteral(passphraseText)}'",
            )
            source.rawQuery("SELECT sqlcipher_export('encrypted')", null).use { cursor ->
                check(cursor.moveToFirst()) { "sqlcipher_export returned no result" }
            }
            source.execSQL("DETACH DATABASE encrypted")
            verifyEncryptedCopy(encryptedFile, passphrase, sourceVersion)
        } finally {
            source.close()
        }
        swapIntoPlace(databaseFile, encryptedFile, previousFile)
    }

    private fun verifyEncryptedCopy(encryptedFile: File, passphrase: ByteArray, expectedUserVersion: Int) {
        val copy =
            SQLiteDatabase.openDatabase(
                encryptedFile.absolutePath,
                passphrase,
                null,
                SQLiteDatabase.OPEN_READONLY,
                null,
            )
        try {
            check(copy.version == expectedUserVersion) {
                "encrypted copy user_version ${copy.version} != source $expectedUserVersion"
            }
            copy.rawQuery("SELECT count(*) FROM sqlite_master WHERE type = 'table'", null).use { cursor ->
                check(cursor.moveToFirst() && cursor.getInt(0) > 0) {
                    "encrypted copy has no tables"
                }
            }
        } finally {
            copy.close()
        }
    }

    private fun swapIntoPlace(databaseFile: File, encryptedFile: File, previousFile: File) {
        // The source handle is closed, which checkpoints the WAL; drop any sidecars
        // so stale plaintext frames cannot attach to the encrypted file.
        for (suffix in listOf("-wal", "-shm", "-journal")) {
            File(databaseFile.path + suffix).delete()
        }
        check(databaseFile.renameTo(previousFile)) {
            "could not move plaintext database aside: $databaseFile"
        }
        if (!encryptedFile.renameTo(databaseFile)) {
            previousFile.renameTo(databaseFile)
            error("could not move encrypted database into place: $encryptedFile")
        }
        previousFile.delete()
    }

    private fun sqlLiteral(value: String): String = value.replace("'", "''")
}
