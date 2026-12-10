package com.stratum.core.infrastructure.db

import java.io.File
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.DisplayName
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir

/**
 * [EncryptedDatabasePreparer] decision coverage with a fake converter and probe:
 * the SQLCipher-backed implementations are exercised end to end by the device
 * test; here the file-state machine itself is pinned down.
 */
class EncryptedDatabasePreparerTest {

    @TempDir
    lateinit var tempDir: File

    private val wrappingKey: SecretKey =
        KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()

    private val databaseFile: File by lazy { File(tempDir, "stratum.db") }

    private var convertCalls = mutableListOf<ByteArray>()
    private var convertFailure: Exception? = null
    private var probeResult = true
    private var probeCalls = 0

    private fun preparer(
        wrappingKeyProvider: () -> SecretKey = { wrappingKey },
        nativeLibraryLoader: () -> Unit = {},
    ): EncryptedDatabasePreparer {
        val keyStore = DatabaseKeyStore(File(tempDir, "key.wrapped"), wrappingKeyProvider)
        val converter = PlaintextDatabaseConverter { _, passphrase ->
            convertFailure?.let { throw it }
            convertCalls += passphrase
        }
        val probe = EncryptedDatabaseProbe { _, _ ->
            probeCalls++
            probeResult
        }
        return EncryptedDatabasePreparer(databaseFile, keyStore, converter, probe, nativeLibraryLoader)
    }

    private fun writePlaintext() {
        databaseFile.writeBytes("SQLite format 3\u0000".toByteArray(Charsets.US_ASCII) + ByteArray(84))
    }

    private fun writeEncrypted() {
        databaseFile.writeBytes(ByteArray(100) { (it * 31 + 7).toByte() })
    }

    @Test
    @DisplayName("missing database file prepares Ready without conversion or probe")
    fun missingFile() {
        val result = preparer().prepare()
        assertTrue(result is EncryptedDatabasePreparer.Result.Ready)
        assertEquals(64, (result as EncryptedDatabasePreparer.Result.Ready).passphrase.size)
        assertTrue(convertCalls.isEmpty())
        assertEquals(0, probeCalls)
    }

    @Test
    @DisplayName("empty database file prepares Ready without conversion or probe")
    fun emptyFile() {
        databaseFile.createNewFile()
        val result = preparer().prepare()
        assertTrue(result is EncryptedDatabasePreparer.Result.Ready)
        assertTrue(convertCalls.isEmpty())
        assertEquals(0, probeCalls)
    }

    @Test
    @DisplayName("plaintext database is converted under the returned passphrase; stale export temp is cleaned first")
    fun plaintextConverts() {
        writePlaintext()
        File(tempDir, "stratum.db" + ENCRYPTED_TEMP_SUFFIX).writeBytes(byteArrayOf(9, 9, 9))
        val result = preparer().prepare()
        assertTrue(result is EncryptedDatabasePreparer.Result.Ready)
        assertEquals(1, convertCalls.size)
        assertTrue(
            convertCalls.single().contentEquals(
                (result as EncryptedDatabasePreparer.Result.Ready).passphrase,
            ),
        )
        assertFalse(File(tempDir, "stratum.db" + ENCRYPTED_TEMP_SUFFIX).exists())
        assertEquals(0, probeCalls)
    }

    @Test
    @DisplayName("conversion failure reports Unavailable and leaves the plaintext file untouched")
    fun conversionFailureDegrades() {
        writePlaintext()
        convertFailure = IllegalStateException("export blew up")
        val result = preparer().prepare()
        assertTrue(result is EncryptedDatabasePreparer.Result.Unavailable)
        assertEquals("export blew up", (result as EncryptedDatabasePreparer.Result.Unavailable).cause.message)
        assertEquals(DatabaseFileState.PLAINTEXT, databaseFileState(databaseFile))
    }

    @Test
    @DisplayName("encrypted database the probe opens prepares Ready untouched")
    fun encryptedOpens() {
        writeEncrypted()
        probeResult = true
        val result = preparer().prepare()
        assertTrue(result is EncryptedDatabasePreparer.Result.Ready)
        assertEquals(1, probeCalls)
        assertTrue(convertCalls.isEmpty())
        assertTrue(databaseFile.exists())
    }

    @Test
    @DisplayName("encrypted database the probe cannot open is foreign and reset to fresh")
    fun encryptedForeignResets() {
        writeEncrypted()
        probeResult = false
        val result = preparer().prepare()
        assertTrue(result is EncryptedDatabasePreparer.Result.Ready)
        assertEquals(1, probeCalls)
        assertFalse(databaseFile.exists())
    }

    @Test
    @DisplayName("encrypted database with a transient keystore failure is preserved untouched")
    fun encryptedTransientKeystoreFailurePreservesFile() {
        DatabaseKeyStore(File(tempDir, "key.wrapped")) { wrappingKey }.loadOrCreatePassphrase()
        writeEncrypted()
        val bytesBefore = databaseFile.readBytes()
        val result =
            preparer { throw IllegalStateException("keystore busy") }.prepare()
        assertTrue(result is EncryptedDatabasePreparer.Result.Unavailable)
        assertEquals(
            "keystore busy",
            (result as EncryptedDatabasePreparer.Result.Unavailable).cause.message,
        )
        assertEquals(0, probeCalls)
        assertTrue(convertCalls.isEmpty())
        assertTrue(databaseFile.exists())
        assertArrayEquals(bytesBefore, databaseFile.readBytes())
    }

    @Test
    @DisplayName("native library load failure reports Unavailable and leaves the file untouched")
    fun nativeLibraryLoadFailure() {
        writeEncrypted()
        val bytesBefore = databaseFile.readBytes()
        val result =
            preparer(nativeLibraryLoader = { throw UnsatisfiedLinkError("no sqlcipher") }).prepare()
        assertTrue(result is EncryptedDatabasePreparer.Result.Unavailable)
        assertEquals(
            "no sqlcipher",
            (result as EncryptedDatabasePreparer.Result.Unavailable).cause.message,
        )
        assertEquals(0, probeCalls)
        assertTrue(convertCalls.isEmpty())
        assertTrue(databaseFile.exists())
        assertArrayEquals(bytesBefore, databaseFile.readBytes())
    }

    @Test
    @DisplayName("fatal JVM errors from the native library load are not swallowed")
    fun nativeLibraryFatalErrorPropagates() {
        val fatal = OutOfMemoryError("boom")
        val thrown =
            org.junit.jupiter.api.Assertions.assertThrows(OutOfMemoryError::class.java) {
                preparer(nativeLibraryLoader = { throw fatal }).prepare()
            }
        assertEquals(fatal, thrown)
    }

    @Test
    @DisplayName("leftover plaintext copy after a landed swap is destroyed, main file kept")
    fun landedSwapCopyDestroyed() {
        writeEncrypted()
        File(tempDir, "stratum.db" + PLAINTEXT_PREVIOUS_SUFFIX).writeBytes(byteArrayOf(1, 2, 3))
        probeResult = true
        val result = preparer().prepare()
        assertTrue(result is EncryptedDatabasePreparer.Result.Ready)
        assertTrue(databaseFile.exists())
        assertFalse(File(tempDir, "stratum.db" + PLAINTEXT_PREVIOUS_SUFFIX).exists())
    }

    @Test
    @DisplayName("plaintext original held aside by an interrupted swap is restored and converted")
    fun interruptedSwapRestores() {
        val previous = File(tempDir, "stratum.db" + PLAINTEXT_PREVIOUS_SUFFIX)
        previous.writeBytes("SQLite format 3\u0000".toByteArray(Charsets.US_ASCII) + ByteArray(84))
        val result = preparer().prepare()
        assertTrue(result is EncryptedDatabasePreparer.Result.Ready)
        assertTrue(databaseFile.exists())
        assertFalse(previous.exists())
        assertEquals(1, convertCalls.size)
    }
}
