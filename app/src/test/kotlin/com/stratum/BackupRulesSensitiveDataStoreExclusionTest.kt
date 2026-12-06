package com.stratum

import com.stratum.core.infrastructure.telemetry.PENDING_CLIENT_LOG_FILE_NAME
import com.stratum.core.infrastructure.workoutoverlay.WORKOUT_OVERLAY_FILE_NAME
import java.io.File
import javax.xml.parsers.DocumentBuilderFactory
import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.DisplayName
import org.junit.jupiter.api.Test
import org.w3c.dom.Document
import org.w3c.dom.Element

/**
 * STR-351: pins the backup-rule exclusion of the sensitive DataStore files —
 * the workout overlay (live workout state incl. logged set values) and the
 * pending client log queue (log payloads). Paths are anchored to the same
 * file-name constants the DataStore delegates use. Non-sensitive preference
 * stores (theme, dashboard, programs UI, check-in timestamps, health-connect
 * flags) deliberately stay in the backup set.
 */
class BackupRulesSensitiveDataStoreExclusionTest {

    private val sensitiveFileNames = listOf(WORKOUT_OVERLAY_FILE_NAME, PENDING_CLIENT_LOG_FILE_NAME)

    @Test
    @DisplayName("backup_rules.xml excludes the sensitive DataStore files")
    fun backupRulesExcludeSensitiveDataStores() {
        val doc = parseXml(xmlFile("backup_rules.xml"))
        for (fileName in sensitiveFileNames) {
            assertTrue(
                sectionExcludes(doc.documentElement, fileName),
                "full-backup-content must exclude datastore/$fileName",
            )
        }
    }

    @Test
    @DisplayName("data_extraction_rules.xml excludes the sensitive DataStore files for cloud backup and device transfer")
    fun dataExtractionRulesExcludeSensitiveDataStores() {
        val doc = parseXml(xmlFile("data_extraction_rules.xml"))
        for (sectionName in listOf("cloud-backup", "device-transfer")) {
            val sections = doc.getElementsByTagName(sectionName)
            assertTrue(sections.length == 1, "expected exactly one <$sectionName> section")
            for (fileName in sensitiveFileNames) {
                assertTrue(
                    sectionExcludes(sections.item(0) as Element, fileName),
                    "<$sectionName> must exclude datastore/$fileName",
                )
            }
        }
    }

    private fun sectionExcludes(section: Element, fileName: String): Boolean {
        val excludes = section.getElementsByTagName("exclude")
        return (0 until excludes.length).any { index ->
            val exclude = excludes.item(index) as Element
            exclude.getAttribute("domain") == "file" &&
                exclude.getAttribute("path") == "datastore/$fileName"
        }
    }

    private fun parseXml(file: File): Document =
        DocumentBuilderFactory.newInstance().newDocumentBuilder().parse(file)

    private fun xmlFile(name: String): File {
        val candidates =
            listOf(
                File("src/main/res/xml/$name"),
                File("app/src/main/res/xml/$name"),
            )
        return candidates.firstOrNull { it.isFile }
            ?: error("cannot locate $name from ${File(".").absolutePath}")
    }
}
