package com.stratum.core.infrastructure.db

import java.io.File
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import org.junit.jupiter.api.Assertions.assertArrayEquals
import org.junit.jupiter.api.Assertions.assertEquals
import org.junit.jupiter.api.Assertions.assertFalse
import org.junit.jupiter.api.Assertions.assertNotEquals
import org.junit.jupiter.api.Assertions.assertThrows
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.DisplayName
import org.junit.jupiter.api.Test
import org.junit.jupiter.api.io.TempDir

/**
 * [DatabaseKeyStore] with a plain JVM AES key standing in for the Android
 * Keystore key: the wrap/unwrap and persistence logic under test is identical;
 * the Keystore glue itself is covered by the device test.
 */
class DatabaseKeyStoreTest {

    @TempDir
    lateinit var tempDir: File

    private val wrappingKey: SecretKey =
        KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()

    private fun store(fileName: String = "key.wrapped") =
        DatabaseKeyStore(File(tempDir, fileName)) { wrappingKey }

    @Test
    @DisplayName("first load mints a 64-char hex passphrase and persists the wrapped blob")
    fun firstLoadMints() {
        val passphrase = store().loadOrCreatePassphrase()
        assertEquals(64, passphrase.size)
        assertTrue(String(passphrase, Charsets.UTF_8).all { it in '0'..'9' || it in 'a'..'f' })
        assertTrue(File(tempDir, "key.wrapped").isFile)
    }

    @Test
    @DisplayName("second load over the same blob returns the identical passphrase")
    fun secondLoadRoundTrips() {
        val first = store().loadOrCreatePassphrase()
        val second = store().loadOrCreatePassphrase()
        assertArrayEquals(first, second)
    }

    @Test
    @DisplayName("the persisted blob never contains the passphrase in the clear")
    fun blobHidesPassphrase() {
        val passphrase = store().loadOrCreatePassphrase()
        val blob = File(tempDir, "key.wrapped").readBytes()
        assertFalse(blob.toList().windowed(passphrase.size).any { it == passphrase.toList() })
        assertNotEquals(String(passphrase, Charsets.UTF_8), String(blob, Charsets.UTF_8))
    }

    @Test
    @DisplayName("a corrupt blob is discarded and replaced with a fresh, stable passphrase")
    fun corruptBlobRegenerates() {
        File(tempDir, "key.wrapped").writeBytes(ByteArray(64) { 0x55 })
        val regenerated = store().loadOrCreatePassphrase()
        assertEquals(64, regenerated.size)
        assertArrayEquals(regenerated, store().loadOrCreatePassphrase())
    }

    @Test
    @DisplayName("a transient unwrap failure preserves the blob and the original passphrase")
    fun transientUnwrapFailurePreservesBlob() {
        val original = store().loadOrCreatePassphrase()
        val blobBefore = File(tempDir, "key.wrapped").readBytes()
        val failingStore =
            DatabaseKeyStore(File(tempDir, "key.wrapped")) {
                throw IllegalStateException("keystore busy")
            }
        val thrown =
            assertThrows(IllegalStateException::class.java) { failingStore.loadOrCreatePassphrase() }
        assertEquals("keystore busy", thrown.message)
        assertArrayEquals(blobBefore, File(tempDir, "key.wrapped").readBytes())
        assertArrayEquals(original, store().loadOrCreatePassphrase())
    }

    @Test
    @DisplayName("a mismatched wrapping key regenerates a fresh, stable passphrase")
    fun wrongWrappingKeyRegenerates() {
        val original = store().loadOrCreatePassphrase()
        val otherKey: SecretKey =
            KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        val otherStore = DatabaseKeyStore(File(tempDir, "key.wrapped")) { otherKey }
        val regenerated = otherStore.loadOrCreatePassphrase()
        assertEquals(64, regenerated.size)
        assertNotEquals(String(original, Charsets.UTF_8), String(regenerated, Charsets.UTF_8))
        assertArrayEquals(regenerated, otherStore.loadOrCreatePassphrase())
    }

    @Test
    @DisplayName("a failed wrap during regeneration leaves the existing blob intact")
    fun failedWrapDuringRegenerationPreservesBlob() {
        val garbage = ByteArray(64) { 0x55 }
        File(tempDir, "key.wrapped").writeBytes(garbage)
        val wrongKey: SecretKey =
            KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        var invocations = 0
        val flakyStore =
            DatabaseKeyStore(File(tempDir, "key.wrapped")) {
                invocations++
                if (invocations == 1) {
                    wrongKey
                } else {
                    throw IllegalStateException("keystore busy")
                }
            }
        val thrown =
            assertThrows(IllegalStateException::class.java) { flakyStore.loadOrCreatePassphrase() }
        assertEquals("keystore busy", thrown.message)
        assertArrayEquals(garbage, File(tempDir, "key.wrapped").readBytes())
    }
}
