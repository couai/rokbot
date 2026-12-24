package dev.rokbot.app

import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.remote.isHttpGatewayUrl
import dev.rokbot.app.data.repo.FOREGROUND_OFFLINE_GRACE_MS
import dev.rokbot.app.data.repo.LONG_BACKGROUND_THRESHOLD_MS
import dev.rokbot.app.data.repo.isStaleSocketResume
import dev.rokbot.app.ui.components.buildStableAvatarCacheKey
import dev.rokbot.app.ui.components.resolveAvatarUrl
import dev.rokbot.app.ui.components.selectEffectiveHttpGatewayUrl
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class R64MobileResumeAndAvatarFixTest {

    @Test
    fun selectEffectiveHttpGatewayUrl_prefersLiveHttpOverTailcatAndStoredHttp() {
        val tailcatLink = "tailcat://connect/tcExampleAddress123456789012345678901234?port=8000"
        assertEquals(
            "http://127.0.0.1:49213",
            selectEffectiveHttpGatewayUrl("http://127.0.0.1:49213/", tailcatLink)
        )
        assertEquals(
            "http://127.0.0.1:49213",
            selectEffectiveHttpGatewayUrl("http://127.0.0.1:49213", "http://192.168.1.5:8000")
        )
        assertEquals(
            "http://192.168.1.5:8000",
            selectEffectiveHttpGatewayUrl(null, "http://192.168.1.5:8000/")
        )
        assertEquals(
            "https://host.example.com",
            selectEffectiveHttpGatewayUrl(tailcatLink, "https://host.example.com/")
        )
        assertNull(selectEffectiveHttpGatewayUrl(tailcatLink, tailcatLink))
        assertNull(selectEffectiveHttpGatewayUrl(null, tailcatLink))
        assertNull(selectEffectiveHttpGatewayUrl("", "  "))
    }

    @Test
    fun resolveAvatarUrl_rejectsTailcatBaseAndAllowsDataUrlsAndLiveLoopback() {
        val tailcatLink = "tailcat://connect/tcExampleAddress123456789012345678901234?port=8000"
        val slimAgent = AgentSummary(id = "bot-1", name = "Bot 1", avatarVersion = "12")
        assertNull(resolveAvatarUrl(slimAgent, tailcatLink))
        assertEquals(
            "http://127.0.0.1:49213/avatars/bot-1?v=12",
            resolveAvatarUrl(slimAgent, "http://127.0.0.1:49213/")
        )

        val relUrlAgent = AgentSummary(id = "bot-2", name = "Bot 2", avatarUrl = "/avatars/bot-2", avatarVersion = "5")
        assertNull(resolveAvatarUrl(relUrlAgent, tailcatLink))
        assertEquals(
            "http://127.0.0.1:49213/avatars/bot-2?v=5",
            resolveAvatarUrl(relUrlAgent, "http://127.0.0.1:49213")
        )

        val dataUrl = "data:image/png;base64,iVBORw0KGgo="
        val inlineAgent = AgentSummary(id = "bot-3", name = "Bot 3", avatarDataUrl = dataUrl)
        assertEquals(dataUrl, resolveAvatarUrl(inlineAgent, tailcatLink))
        assertEquals(dataUrl, resolveAvatarUrl(inlineAgent, null))
    }

    @Test
    fun buildStableAvatarCacheKey_ignoresLoopbackPortChanges() {
        val keyA = buildStableAvatarCacheKey("bot-1", "12", "http://127.0.0.1:41001/avatars/bot-1?v=12")
        val keyB = buildStableAvatarCacheKey("bot-1", "12", "http://127.0.0.1:49213/avatars/bot-1?v=12")
        assertEquals("bot_avatar:bot-1:v:12", keyA)
        assertEquals(keyA, keyB)

        val noVerA = buildStableAvatarCacheKey("bot-2", null, "http://127.0.0.1:41001/avatars/bot-2?foo=bar")
        val noVerB = buildStableAvatarCacheKey("bot-2", null, "http://127.0.0.1:49213/avatars/bot-2?foo=bar")
        assertEquals(noVerA, noVerB)
        assertNull(buildStableAvatarCacheKey("bot-3", "1", "data:image/png;base64,abc"))
    }

    @Test
    fun resumeThresholdsAndHttpUrlHelper_preserveExistingContracts() {
        assertEquals(30_000L, LONG_BACKGROUND_THRESHOLD_MS)
        assertEquals(8_000L, FOREGROUND_OFFLINE_GRACE_MS)
        assertFalse(isStaleSocketResume(0L, 10_000L))
        assertFalse(isStaleSocketResume(1_000L, 5_999L))
        assertTrue(isStaleSocketResume(1_000L, 6_000L))
        assertTrue(isStaleSocketResume(1_000L, 35_000L))

        assertTrue(isHttpGatewayUrl("http://127.0.0.1:49213"))
        assertTrue(isHttpGatewayUrl("HTTPS://rokbot.example.com"))
        assertFalse(isHttpGatewayUrl("tailcat://connect/tc12345?port=8000"))
        assertFalse(isHttpGatewayUrl("   "))
        assertFalse(isHttpGatewayUrl(null))
    }
}
