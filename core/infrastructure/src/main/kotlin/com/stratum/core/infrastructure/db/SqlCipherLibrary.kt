package com.stratum.core.infrastructure.db

/**
 * Loads SQLCipher's native library exactly once, before any SQLCipher class
 * touches its native methods (STR-351).
 *
 * sqlcipher-android ships its native code in the AAR but does not load it
 * automatically: opening a database without this call dies with
 * [UnsatisfiedLinkError] on `SQLiteConnection.nativeOpen`. The production
 * preparer (`forInstall`) injects this load into
 * [EncryptedDatabasePreparer.prepare], the one point every SQLCipher
 * touchpoint — plaintext conversion, the probe, and the Room open — runs
 * after.
 */
internal object SqlCipherLibrary {
    private var loaded = false

    @Synchronized
    fun ensureLoaded() {
        if (!loaded) {
            System.loadLibrary("sqlcipher")
            loaded = true
        }
    }
}
