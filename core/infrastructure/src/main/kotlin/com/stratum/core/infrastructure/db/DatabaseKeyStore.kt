package com.stratum.core.infrastructure.db

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.io.File
import java.security.KeyStore
import java.security.SecureRandom
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Per-install SQLCipher passphrase for [StratumDatabase] (STR-351).
 *
 * The passphrase is 256 random bits, hex-encoded. It is never stored in the clear:
 * the stored blob is the passphrase AES/GCM-wrapped under a key held in the Android
 * Keystore, and the blob itself lives in `noBackupFilesDir`. Neither half ever enters
 * the Android backup set — Keystore keys are never backed up, and the platform excludes
 * `noBackupFilesDir` from both cloud backup and device transfer. A restored or
 * transferred database file therefore arrives without a usable key and is treated as
 * foreign by [EncryptedDatabasePreparer]; that is the accepted STR-351 cost (signed-in
 * users restore from cloud sync instead).
 *
 * If the wrapped blob can no longer be unwrapped (Keystore key invalidated or wiped),
 * the blob is discarded and a fresh passphrase is generated; the caller detects the
 * now-foreign database through its open probe and resets it.
 */
class DatabaseKeyStore(
    private val wrappedKeyFile: File,
    private val wrappingKey: () -> SecretKey,
) {
    /** Returns the persisted passphrase, or generates, wraps and persists a new one. */
    fun loadOrCreatePassphrase(): ByteArray {
        if (wrappedKeyFile.isFile) {
            val wrapped = wrappedKeyFile.readBytes()
            if (wrapped.size > GCM_IV_BYTES) {
                try {
                    return unwrap(wrapped)
                } catch (ignored: Exception) {
                    // Key lost or blob corrupt: fall through and mint a replacement.
                    // The database encrypted under the old passphrase reads as foreign
                    // to the preparer's probe and is reset there.
                    wrappedKeyFile.delete()
                }
            }
        }
        val passphrase = generatePassphrase()
        wrappedKeyFile.parentFile?.mkdirs()
        wrappedKeyFile.writeBytes(wrap(passphrase))
        return passphrase
    }

    private fun generatePassphrase(): ByteArray {
        val raw = ByteArray(PASSPHRASE_RANDOM_BYTES)
        SecureRandom().nextBytes(raw)
        val hex = StringBuilder(raw.size * HEX_DIGITS_PER_BYTE)
        for (byte in raw) {
            val value = byte.toInt() and BYTE_MASK
            hex.append(HEX_DIGITS[value shr HEX_SHIFT]).append(HEX_DIGITS[value and HEX_LOW_MASK])
        }
        return hex.toString().toByteArray(Charsets.UTF_8)
    }

    private fun wrap(passphrase: ByteArray): ByteArray {
        val cipher = Cipher.getInstance(GCM_TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, wrappingKey())
        return cipher.iv + cipher.doFinal(passphrase)
    }

    private fun unwrap(wrapped: ByteArray): ByteArray {
        val cipher = Cipher.getInstance(GCM_TRANSFORMATION)
        val iv = wrapped.copyOfRange(0, GCM_IV_BYTES)
        cipher.init(Cipher.DECRYPT_MODE, wrappingKey(), GCMParameterSpec(GCM_TAG_BITS, iv))
        return cipher.doFinal(wrapped.copyOfRange(GCM_IV_BYTES, wrapped.size))
    }

    companion object {
        private const val PASSPHRASE_RANDOM_BYTES = 32
        private const val HEX_DIGITS_PER_BYTE = 2
        private const val BYTE_MASK = 0xFF
        private const val HEX_LOW_MASK = 0x0F
        private const val HEX_SHIFT = 4
        private const val GCM_IV_BYTES = 12
        private const val GCM_TAG_BITS = 128
        private const val GCM_TRANSFORMATION = "AES/GCM/NoPadding"
        private const val HEX_DIGITS = "0123456789abcdef"

        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val WRAPPING_KEY_ALIAS = "stratum.db.keywrap"
        private const val WRAPPED_KEY_FILE_NAME = "stratum_db_key.wrapped"

        /** Production store for this install: Keystore wrapping key + no-backup blob. */
        fun forInstall(context: Context): DatabaseKeyStore =
            DatabaseKeyStore(
                wrappedKeyFile = File(context.noBackupFilesDir, WRAPPED_KEY_FILE_NAME),
                wrappingKey = ::androidKeystoreWrappingKey,
            )

        private fun androidKeystoreWrappingKey(): SecretKey {
            val keyStore = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
            (keyStore.getKey(WRAPPING_KEY_ALIAS, null) as? SecretKey)?.let { return it }
            val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
            generator.init(
                KeyGenParameterSpec.Builder(
                    WRAPPING_KEY_ALIAS,
                    KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
                )
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .build(),
            )
            return generator.generateKey()
        }
    }
}
