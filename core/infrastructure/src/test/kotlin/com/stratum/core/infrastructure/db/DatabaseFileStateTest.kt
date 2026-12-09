package com.stratum.core.infrastructure.db

import java.io.File
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.DisplayName
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir

class DatabaseFileStateTest {

    @TempDir
    lateinit var tempDir: File

    @Test
    @DisplayName("missing file is MISSING")
    fun missingFile() {
        assertEquals(DatabaseFileState.MISSING, databaseFileState(File(tempDir, "absent.db")))
    }

    @Test
    @DisplayName("zero-length file is EMPTY")
    fun emptyFile() {
        val file = File(tempDir, "empty.db").apply { createNewFile() }
        assertEquals(DatabaseFileState.EMPTY, databaseFileState(file))
    }

    @Test
    @DisplayName("file with the SQLite magic header is PLAINTEXT")
    fun plaintextHeader() {
        val file = File(tempDir, "plain.db")
        file.writeBytes("SQLite format 3\u0000".toByteArray(Charsets.US_ASCII) + ByteArray(84))
        assertEquals(DatabaseFileState.PLAINTEXT, databaseFileState(file))
    }

    @Test
    @DisplayName("file with non-SQLite header bytes is ENCRYPTED")
    fun encryptedHeader() {
        val file = File(tempDir, "cipher.db")
        file.writeBytes(ByteArray(100) { (it * 31 + 7).toByte() })
        assertEquals(DatabaseFileState.ENCRYPTED, databaseFileState(file))
    }

    @Test
    @DisplayName("short non-empty file cannot carry the header and reads ENCRYPTED")
    fun shortFile() {
        val file = File(tempDir, "short.db")
        file.writeBytes(byteArrayOf(1, 2, 3, 4))
        assertEquals(DatabaseFileState.ENCRYPTED, databaseFileState(file))
    }
}
