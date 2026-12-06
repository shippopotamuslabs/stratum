package com.stratum.core.infrastructure.db

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import androidx.test.ext.junit.runners.AndroidJUnit4
import java.io.File
import net.zetetic.database.sqlcipher.SupportOpenHelperFactory
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * STR-351 device coverage for the SQLCipher open path. Robolectric cannot load
 * SQLCipher's native library, so the real conversion is exercised here against
 * a genuine legacy database: one written by the current production builder
 * (Room + framework SQLite, plaintext) and seeded with raw SQL rows in stored
 * form, exactly what an upgrading install presents on first launch.
 *
 * The seeded row lives in `onboarding_progress`; assertions read it back with
 * raw SQL so the test pins file-level behavior, not DAO mapping.
 */
@RunWith(AndroidJUnit4::class)
class EncryptedDatabaseMigrationDeviceTest {

    private val context: Context
        get() = ApplicationProvider.getApplicationContext()

    private val databaseFile: File
        get() = context.getDatabasePath(StratumDatabase.DATABASE_NAME)

    private val wrappedKeyFile: File
        get() = File(context.noBackupFilesDir, "stratum_db_key.wrapped")

    @Before
    fun setUp() {
        resetInstall()
    }

    @After
    fun tearDown() {
        resetInstall()
    }

    private fun resetInstall() {
        deleteDatabaseFiles(databaseFile)
        wrappedKeyFile.delete()
    }

    @Test
    fun plaintextLegacyDatabaseIsConvertedInPlaceAndKeepsItsRows() {
        seedLegacyPlaintextDatabase()
        assertEquals(DatabaseFileState.PLAINTEXT, databaseFileState(databaseFile))

        val passphrase = prepareReady()
        val database = openRoom(passphrase)
        database.openHelper.writableDatabase
            .query("SELECT currentStep FROM onboarding_progress WHERE id = 'ob-1'")
            .use { cursor ->
                assertTrue(cursor.moveToFirst())
                assertEquals("Welcome", cursor.getString(0))
            }
        database.close()
        assertEquals(DatabaseFileState.ENCRYPTED, databaseFileState(databaseFile))
    }

    @Test
    fun wrongPassphraseCannotOpenTheConvertedDatabase() {
        seedLegacyPlaintextDatabase()
        prepareReady()
        val wrong = openRoom("0".repeat(64).toByteArray(Charsets.UTF_8))
        assertThrows(Exception::class.java) {
            wrong.openHelper.writableDatabase
                .query("SELECT count(*) FROM onboarding_progress")
                .use { cursor -> cursor.moveToFirst() }
        }
        wrong.close()
    }

    @Test
    fun databaseRestoredWithoutItsKeyIsResetToFresh() {
        seedLegacyPlaintextDatabase()
        val passphrase = prepareReady()
        openRoom(passphrase).close()

        // A cloud restore / device transfer onto a new phone: the database file
        // arrives, the wrapped key (noBackupFilesDir + Keystore) does not.
        wrappedKeyFile.delete()

        val newPassphrase = prepareReady()
        val database = openRoom(newPassphrase)
        database.openHelper.writableDatabase
            .query("SELECT count(*) FROM onboarding_progress")
            .use { cursor ->
                assertTrue(cursor.moveToFirst())
                assertEquals(0, cursor.getInt(0))
            }
        assertEquals(STRATUM_SCHEMA_VERSION, database.openHelper.writableDatabase.version)
        database.close()
    }

    @Test
    fun freshInstallCreatesAnEncryptedDatabase() {
        val passphrase = prepareReady()
        val database = openRoom(passphrase)
        database.openHelper.writableDatabase.execSQL(
            "INSERT INTO onboarding_progress " +
                "(id, currentStep, startedAt, completedAt, selected_path, " +
                "updated_at_epoch_millis, pending_sync) " +
                "VALUES ('ob-1', 'Welcome', 1000, NULL, NULL, 2000, 0)",
        )
        database.close()
        assertEquals(DatabaseFileState.ENCRYPTED, databaseFileState(databaseFile))
    }

    /** Writes a current-schema plaintext database the way the shipped app does. */
    private fun seedLegacyPlaintextDatabase() {
        val legacy =
            Room.databaseBuilder(context, StratumDatabase::class.java, StratumDatabase.DATABASE_NAME)
                .withProductionMigrations()
                .fallbackToDestructiveMigration(dropAllTables = true)
                .build()
        legacy.openHelper.writableDatabase.execSQL(
            "INSERT INTO onboarding_progress " +
                "(id, currentStep, startedAt, completedAt, selected_path, " +
                "updated_at_epoch_millis, pending_sync) " +
                "VALUES ('ob-1', 'Welcome', 1000, NULL, NULL, 2000, 0)",
        )
        legacy.close()
    }

    private fun prepareReady(): ByteArray {
        val result = EncryptedDatabasePreparer.forInstall(context).prepare()
        assertTrue("expected Ready but was $result", result is EncryptedDatabasePreparer.Result.Ready)
        return (result as EncryptedDatabasePreparer.Result.Ready).passphrase
    }

    private fun openRoom(passphrase: ByteArray): StratumDatabase =
        Room.databaseBuilder(context, StratumDatabase::class.java, StratumDatabase.DATABASE_NAME)
            .withProductionMigrations()
            .fallbackToDestructiveMigration(dropAllTables = true)
            .openHelperFactory(SupportOpenHelperFactory(passphrase))
            .build()
}
