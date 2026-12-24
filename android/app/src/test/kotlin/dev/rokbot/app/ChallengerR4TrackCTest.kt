package dev.rokbot.app

import dev.rokbot.app.data.model.AgentDraftResponse
import dev.rokbot.app.data.model.AutomationWebhookCredential
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.data.remote.HostHttpException
import dev.rokbot.app.ui.chat.AudioBubbleCoordinator
import dev.rokbot.app.ui.detail.parseWebhookTestError
import dev.rokbot.app.ui.detail.resolveWebhookIdForCredential
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ChallengerR4TrackCTest {

    @After
    fun tearDown() {
        AudioBubbleCoordinator.resetForTest()
    }

    @Test
    fun `C1 BotToolPermissions decoding handles malformed JSON, missing fields, and empty maps safely`() {
        assertNull(HostApiService.decodeBotToolPermissionsResponse("", fallbackAgentId = "b1"))
        assertNull(HostApiService.decodeBotToolPermissionsResponse("{not-json", fallbackAgentId = "b1"))
        assertNull(HostApiService.decodeBotToolPermissionsResponse("[]", fallbackAgentId = "b1"))
        assertNull(HostApiService.decodeBotToolPermissionsResponse("""{"ok":false}""", fallbackAgentId = "b1"))

        val minimal = HostApiService.decodeBotToolPermissionsResponse("""{}""", fallbackAgentId = "b-fallback")
        assertNotNull(minimal)
        assertEquals("b-fallback", minimal!!.agentId)
        assertEquals("ask", minimal.defaultLevel)
        assertTrue(minimal.tools.isEmpty())
        assertTrue(minimal.connectors.isEmpty())

        val partial = HostApiService.decodeBotToolPermissionsResponse(
            """{"ok":true,"permissions":{"agentId":"b2","defaultLevel":"allow","tools":{"exec":"deny"}}}""",
            fallbackAgentId = "ignored"
        )
        assertNotNull(partial)
        assertEquals("b2", partial!!.agentId)
        assertEquals("allow", partial.defaultLevel)
        assertEquals("deny", partial.tools["exec"])
        assertEquals(1, partial.tools.size)
    }

    @Test
    fun `C2 parseWebhookTestError handles 409, 404, 500, malformed JSON, and blank messages`() {
        val paused409 = parseWebhookTestError(HostHttpException(409, """{"ok":false,"error":"routine is paused"}"""), isZh = false)
        assertTrue(paused409.contains("paused", ignoreCase = true))
        assertTrue(paused409.contains("409"))

        val disabled409 = parseWebhookTestError(HostHttpException(409, """{"error":"webhook is disabled"}"""), isZh = false)
        assertTrue(disabled409.contains("disabled", ignoreCase = true))
        assertTrue(disabled409.contains("409"))

        val custom409 = parseWebhookTestError(HostHttpException(409, """{"message":"custom conflict"}"""), isZh = false)
        assertEquals("custom conflict (HTTP 409)", custom409)

        val err500 = parseWebhookTestError(HostHttpException(500, """{"error":"upstream timeout"}"""), isZh = false)
        assertEquals("upstream timeout", err500)

        val malformed = parseWebhookTestError(HostHttpException(500, "{broken-json"), isZh = false)
        assertEquals("{broken-json", malformed)

        val blankErr = parseWebhookTestError(RuntimeException(""), isZh = false)
        assertEquals("Webhook test failed", blankErr)

        val blankZh = parseWebhookTestError(RuntimeException("   "), isZh = true)
        assertEquals("Webhook 测试失败", blankZh)

        // URL fallback ignores query/fragment
        val cred = AutomationWebhookCredential(webhookUrl = "/webhooks/trigger/wh_abc123?token=1#frag")
        assertEquals("wh_abc123", resolveWebhookIdForCredential(cred))
    }

    @Test
    fun `C3 AudioBubbleCoordinator multi-key pause, unregister cleanup, and auto-advance boundaries`() {
        val log = mutableListOf<String>()
        AudioBubbleCoordinator.register("k1", onStart = { log += "start:k1" }, onPause = { log += "pause:k1" })
        AudioBubbleCoordinator.register("k2", onStart = { log += "start:k2" }, onPause = { log += "pause:k2" })
        AudioBubbleCoordinator.register("k3", onStart = { log += "start:k3" }, onPause = { log += "pause:k3" })

        AudioBubbleCoordinator.activate("k1")
        AudioBubbleCoordinator.activate("k2")
        assertEquals(listOf("pause:k1"), log)
        assertEquals("k2", AudioBubbleCoordinator.activeMemoKey.value)

        // pauseActive targeting non-active key is a no-op
        AudioBubbleCoordinator.pauseActive("k1")
        assertEquals("k2", AudioBubbleCoordinator.activeMemoKey.value)

        // Unregistering middle key k2 clears active and preserves k1 -> k3 advance order
        AudioBubbleCoordinator.unregister("k2")
        assertNull(AudioBubbleCoordinator.activeMemoKey.value)

        AudioBubbleCoordinator.setAutoAdvanceEnabled(true)
        AudioBubbleCoordinator.activate("k1")
        assertTrue(AudioBubbleCoordinator.onPlaybackEnded("k1"))
        assertEquals("k3", AudioBubbleCoordinator.activeMemoKey.value)
        assertTrue("start:k3" in log)

        // Ending non-active k1 while k3 is active does not clobber k3 when auto-advance off
        AudioBubbleCoordinator.setAutoAdvanceEnabled(false)
        assertFalse(AudioBubbleCoordinator.onPlaybackEnded("k1"))
        assertEquals("k3", AudioBubbleCoordinator.activeMemoKey.value)
    }

    @Test
    fun `C4 AgentDraftResponse decodes empty, null replyTo, missing draft wrapper, and extra fields`() {
        val emptyFlat = HostEventDecoder.json.decodeFromString<AgentDraftResponse>(
            """{"ok":true,"agentId":"b1","text":"","replyTo":null,"updatedAtMs":0,"extraField":"ignored"}"""
        )
        assertEquals("", emptyFlat.resolvedText())
        assertNull(emptyFlat.resolvedReplyTo())
        assertEquals(0L, emptyFlat.resolvedUpdatedAtMs())

        val wrappedWithReply = HostEventDecoder.json.decodeFromString<AgentDraftResponse>(
            """{"ok":true,"draft":{"agentId":"b2","text":"sync","replyTo":"m-9","updatedAtMs":42}}"""
        )
        assertEquals("sync", wrappedWithReply.resolvedText())
        assertEquals("m-9", wrappedWithReply.resolvedReplyTo())
        assertEquals(42L, wrappedWithReply.resolvedUpdatedAtMs())
    }
}
