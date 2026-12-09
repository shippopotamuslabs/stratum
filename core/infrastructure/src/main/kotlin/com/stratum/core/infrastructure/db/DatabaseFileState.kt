package com.stratum.core.infrastructure.db

import java.io.File

/**
 * On-disk state of the Room database file, decided by its first bytes (STR-351).
 * A plaintext SQLite file starts with the magic header `SQLite format 3\u0000`;
 * a SQLCipher file starts with its random salt, so anything else with content is
 * treated as encrypted (this install's key or a foreign one — the open probe in
 * [EncryptedDatabasePreparer] tells those apart).
 */
enum class DatabaseFileState {
    MISSING,
    EMPTY,
    PLAINTEXT,
    ENCRYPTED,
}

private val SQLITE_PLAINTEXT_HEADER = "SQLite format 3\u0000".toByteArray(Charsets.US_ASCII)

/** Classifies [file] by existence, length and header magic. */
fun databaseFileState(file: File): DatabaseFileState {
    if (!file.exists()) return DatabaseFileState.MISSING
    if (file.length() == 0L) return DatabaseFileState.EMPTY
    val header = ByteArray(SQLITE_PLAINTEXT_HEADER.size)
    val read = file.inputStream().use { it.read(header) }
    val isPlaintext =
        read == header.size && header.contentEquals(SQLITE_PLAINTEXT_HEADER)
    return if (isPlaintext) DatabaseFileState.PLAINTEXT else DatabaseFileState.ENCRYPTED
}

/** Deletes [databaseFile] and its SQLite sidecar files (`-wal`, `-shm`, `-journal`). */
internal fun deleteDatabaseFiles(databaseFile: File) {
    for (suffix in DATABASE_SIDECAR_SUFFIXES) {
        File(databaseFile.path + suffix).delete()
    }
    databaseFile.delete()
}

private val DATABASE_SIDECAR_SUFFIXES = listOf("-wal", "-shm", "-journal")
