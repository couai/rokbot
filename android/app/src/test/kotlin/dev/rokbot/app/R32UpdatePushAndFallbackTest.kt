package dev.rokbot.app

import dev.rokbot.app.data.remote.HostEvent
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.data.remote.SseFrame
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class R32UpdatePushAndFallbackTest {
    @Test
    fun decodesAppUpdateSseChannelFrame() {
        val frame = SseFrame(
            id = "evt-upd-1",
            event = null,
            data = """
                {
                  "channel": "app-update",
                  "payload": {
                    "platform": "android",
                    "versionName": "0.1.34",
                    "versionCode": 34,
                    "downloadUrl": "https://updates.rokbot.cosfoc.com/latest/RokBot-android-latest.apk",
                    "releaseNotes": "Incremental update support"
                  }
                }
            """.trimIndent()
        )
        val decoded = HostEventDecoder.decodeEventFrame(frame)
        assertTrue(decoded is HostEvent.AppUpdateAvailable)
        val ev = decoded as HostEvent.AppUpdateAvailable
        assertEquals("android", ev.platform)
        assertEquals("0.1.34", ev.versionName)
        assertEquals(34L, ev.versionCode)
        assertEquals("https://updates.rokbot.cosfoc.com/latest/RokBot-android-latest.apk", ev.downloadUrl)
        assertEquals("Incremental update support", ev.releaseNotes)
    }

    @Test
    fun decodesAppUpdateFallbackVersionField() {
        val frame = SseFrame(
            id = "evt-upd-2",
            event = null,
            data = """{"channel":"app-update","payload":{"platform":"all","version":"0.2.0","notes":"New build"}}"""
        )
        val decoded = HostEventDecoder.decodeEventFrame(frame) as? HostEvent.AppUpdateAvailable
        assertEquals("all", decoded?.platform)
        assertEquals("0.2.0", decoded?.versionName)
        assertEquals("New build", decoded?.releaseNotes)
    }
}
