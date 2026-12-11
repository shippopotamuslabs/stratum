package com.stratum.core.infrastructure.db

import android.content.Context
import androidx.sqlite.db.SupportSQLiteOpenHelper
import java.io.File
import net.zetetic.database.sqlcipher.SQLiteDatabase
import net.zetetic.database.sqlcipher.SupportOpenHelperFactory

/**
 * Room open-helper factory that opens the database under this result's passphrase.
 * A [EncryptedDatabasePreparer.Result.Ready] only exists after `prepare()` has
 * loaded the SQLCipher native library, so no load is repeated here.
 */
fun EncryptedDatabasePreparer.Result.Ready.openHelperFactory(): SupportSQLiteOpenHelper.Factory =
    SupportOpenHelperFactory(passphrase)

/** Probe: can this install's passphrase actually open the encrypted file? */
fun interface EncryptedDatabaseProbe {
    fun canOpen(databaseFile: File, passphrase: ByteArray): Boolean
}

/**
 * SQLCipher probe: a wrong key fails the first read with `file is not a database`.
 * The native library is already loaded by the time the preparer consults this
 * probe; if it somehow were not, the resulting LinkageError is deliberately not
 * caught here — it must never read as "this passphrase cannot open the file",
 * the verdict that deletes the database as foreign. It propagates to prepare(),
 * which degrades to Unavailable with the file untouched.
 */
class SqlCipherDatabaseProbe : EncryptedDatabaseProbe {
    override fun canOpen(databaseFile: File, passphrase: ByteArray): Boolean =
        try {
            val database =
                SQLiteDatabase.openDatabase(
                    databaseFile.absolutePath,
                    passphrase,
                    null,
                    SQLiteDatabase.OPEN_READONLY,
                    null,
                )
            try {
                database.rawQuery("SELECT count(*) FROM sqlite_master", null).use { cursor ->
                    cursor.moveToFirst()
                }
                true
            } finally {
                database.close()
            }
        } catch (ignored: Exception) {
            false
        }
}

/**
 * Prepares [StratumDatabase]'s file for an encrypted open (STR-351). Runs once,
 * synchronously, before the Room builder in `DataModule`:
 *
 * - No file (or an empty one): fresh install — Room creates the database under
 *   this install's passphrase from the start.
 * - Plaintext file: an existing install upgrading — the file is converted in
 *   place by [PlaintextDatabaseConverter] under this install's passphrase.
 * - Encrypted file that opens under this install's passphrase: the normal path.
 * - Encrypted file that does not open: a foreign database — restored from cloud
 *   backup or transferred from another device, encrypted under a key this device
 *   never held (the passphrase's Keystore wrapping key and no-backup blob do not
 *   travel). The file is deleted and Room recreates it empty. This is the
 *   accepted STR-351 cost: signed-in users converge back from cloud sync, and
 *   the sync prefs record (excluded from backup since STR-206) already treats a
 *   restored database as untrusted.
 *
 * Any failure degrades to [Result.Unavailable] — the caller opens the database
 * exactly as it did before STR-351 and preparation retries on the next launch.
 * Every failure preserves all files untouched; the foreign reset above happens
 * only when the probe cannot open the file under this install's passphrase.
 */
class EncryptedDatabasePreparer(
    private val databaseFile: File,
    private val keyStore: DatabaseKeyStore,
    private val converter: PlaintextDatabaseConverter,
    private val probe: EncryptedDatabaseProbe,
    private val nativeLibraryLoader: () -> Unit,
) {
    sealed interface Result {
        /** Open Room with SQLCipher and this passphrase. */
        class Ready(val passphrase: ByteArray) : Result

        /** Encryption could not be prepared; open without it and retry next launch. */
        class Unavailable(val cause: Throwable) : Result
    }

    fun prepare(): Result =
        try {
            // The single SQLCipher native-library load for the whole flow: every
            // later touchpoint (converter, probe, Room open) runs under prepare().
            // The production preparer injects the real load; JVM unit tests inject
            // a fake, where no native library exists to load.
            nativeLibraryLoader()
            prepareDatabase()
        } catch (error: Exception) {
            Result.Unavailable(error)
        } catch (error: LinkageError) {
            // A missing or unloadable native library surfaces as an Error, not an
            // Exception; it degrades like any other preparation failure. Fatal
            // JVM errors (VirtualMachineError, ThreadDeath) are not caught and
            // still terminate the process.
            Result.Unavailable(error)
        }

    private fun prepareDatabase(): Result {
        recoverInterruptedConversion()
        return when (databaseFileState(databaseFile)) {
            DatabaseFileState.MISSING, DatabaseFileState.EMPTY ->
                Result.Ready(keyStore.loadOrCreatePassphrase())
            DatabaseFileState.PLAINTEXT -> {
                val passphrase = keyStore.loadOrCreatePassphrase()
                converter.convert(databaseFile, passphrase)
                Result.Ready(passphrase)
            }
            DatabaseFileState.ENCRYPTED -> {
                val passphrase = keyStore.loadOrCreatePassphrase()
                if (probe.canOpen(databaseFile, passphrase)) {
                    Result.Ready(passphrase)
                } else {
                    deleteDatabaseFiles(databaseFile)
                    Result.Ready(passphrase)
                }
            }
        }
    }

    /**
     * A conversion interrupted mid-swap leaves either the plaintext original held
     * aside (swap never landed — put it back) or a lingering plaintext copy next
     * to the landed encrypted file (swap landed — destroy the copy). A leftover
     * export temp with the original still in place is incomplete; delete it.
     */
    private fun recoverInterruptedConversion() {
        val directory = databaseFile.parentFile ?: return
        val previousFile = File(directory, databaseFile.name + PLAINTEXT_PREVIOUS_SUFFIX)
        val tempFile = File(directory, databaseFile.name + ENCRYPTED_TEMP_SUFFIX)
        if (previousFile.exists()) {
            if (databaseFile.exists()) {
                deleteDatabaseFiles(previousFile)
            } else {
                previousFile.renameTo(databaseFile)
            }
        } else if (tempFile.exists() && databaseFile.exists()) {
            deleteDatabaseFiles(tempFile)
        }
    }

    companion object {
        /** Production preparer for the app's [StratumDatabase] file. */
        fun forInstall(context: Context): EncryptedDatabasePreparer =
            EncryptedDatabasePreparer(
                databaseFile = context.getDatabasePath(StratumDatabase.DATABASE_NAME),
                keyStore = DatabaseKeyStore.forInstall(context),
                converter = SqlCipherPlaintextConverter(),
                probe = SqlCipherDatabaseProbe(),
                nativeLibraryLoader = SqlCipherLibrary::ensureLoaded,
            )
    }
}
