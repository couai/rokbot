package dev.rokbot.app

import dev.rokbot.app.data.model.AutoReviewInstructions
import dev.rokbot.app.data.model.HostSettings
import dev.rokbot.app.data.model.NotificationsSettings
import dev.rokbot.app.data.repo.reconcileHostSettingsNotifications
import dev.rokbot.app.ui.chat.computeSingleImageSizeDp
import dev.rokbot.app.ui.settings.buildAutoReviewSettingsPatch
import dev.rokbot.nativeapp.UpdateManager
import kotlinx.serialization.json.boolean
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class R38ImagePerfUpdateSettingsTest {

    @Test
    fun `computeSingleImageSizeDp keeps tall portrait and wide images strictly bounded`() {
        // Tall phone screenshot (9:20 = 0.45f) — previously overflowed heightIn and lost left rounded corners
        val (tw, th) = computeSingleImageSizeDp(0.45f)
        assertTrue("Expected width in 140..264, got $tw", tw in 140f..264f)
        assertTrue("Expected height in 120..300, got $th", th in 120f..300f)
        assertEquals(300f, th, 0.01f)
        assertEquals(140f, tw, 0.01f)

        // Ultra-tall screenshot (0.2f)
        val (utw, uth) = computeSingleImageSizeDp(0.2f)
        assertTrue(utw in 140f..264f)
        assertTrue(uth in 120f..300f)

        // Square (1:1)
        val (sw, sh) = computeSingleImageSizeDp(1.0f)
        assertEquals(264f, sw, 0.01f)
        assertEquals(264f, sh, 0.01f)

        // Wide (16:9)
        val (ww, wh) = computeSingleImageSizeDp(16f / 9f)
        assertEquals(264f, ww, 0.01f)
        assertTrue(wh in 120f..300f)

        // Null / invalid fallback
        assertEquals(240f to 240f, computeSingleImageSizeDp(null))
        assertEquals(240f to 240f, computeSingleImageSizeDp(Float.NaN))
        assertEquals(240f to 240f, computeSingleImageSizeDp(0f))
    }

    @Test
    fun `UpdateManager rejects legacy package mismatch and triggers public feed fallback`() {
        assertFalse(UpdateManager.isCompatibleManifestPackage("dev.rokbot.app", "dev.rokbot.local"))
        assertFalse(UpdateManager.isCompatibleManifestPackage("dev.rokbot.app", ""))
        assertTrue(UpdateManager.isCompatibleManifestPackage("dev.rokbot.app", "dev.rokbot.app"))

        assertTrue(
            UpdateManager.shouldFallbackFromPairedHost(
                true,
                "http://192.168.1.5:1340/local/updates/android.json",
                UpdateManager.DEFAULT_PUBLIC_FEED_URL
            )
        )
        assertFalse(
            UpdateManager.shouldFallbackFromPairedHost(
                false,
                UpdateManager.DEFAULT_PUBLIC_FEED_URL,
                UpdateManager.DEFAULT_PUBLIC_FEED_URL
            )
        )
        assertFalse(
            UpdateManager.shouldFallbackFromPairedHost(
                true,
                "https://updates.rokbot.cosfoc.com/local/updates/android.json",
                UpdateManager.DEFAULT_PUBLIC_FEED_URL
            )
        )
    }

    @Test
    fun `buildAutoReviewSettingsPatch always sends full required legacy Host schema`() {
        val current = AutoReviewInstructions(
            isEnabled = false,
            allowInstructions = listOf("allow git status", "allow ls"),
            blockInstructions = listOf("block rm -rf")
        )
        val patch = buildAutoReviewSettingsPatch(enabled = true, current = current)
        val nested = patch["autoReviewInstructions"]!!.jsonObject
        assertEquals(true, nested["isEnabled"]!!.jsonPrimitive.boolean)
        assertEquals(
            listOf("allow git status", "allow ls"),
            nested["allowInstructions"]!!.jsonArray.map { it.jsonPrimitive.content }
        )
        assertEquals(
            listOf("block rm -rf"),
            nested["blockInstructions"]!!.jsonArray.map { it.jsonPrimitive.content }
        )
    }

    @Test
    fun `reconcileHostSettingsNotifications preserves local override against stale legacy Host`() {
        val staleHost = HostSettings(notifications = NotificationsSettings(isEnabled = false))
        assertTrue(reconcileHostSettingsNotifications(staleHost, localOverride = true).notifications.isEnabled)
        assertFalse(reconcileHostSettingsNotifications(staleHost, localOverride = null).notifications.isEnabled)

        val enabledHost = HostSettings(notifications = NotificationsSettings(isEnabled = true))
        assertFalse(reconcileHostSettingsNotifications(enabledHost, localOverride = false).notifications.isEnabled)
        assertTrue(reconcileHostSettingsNotifications(enabledHost, localOverride = null).notifications.isEnabled)
    }
}
