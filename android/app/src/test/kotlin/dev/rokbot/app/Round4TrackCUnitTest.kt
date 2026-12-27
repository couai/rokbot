package dev.rokbot.app

import dev.rokbot.app.data.model.AgentDraftResponse
import dev.rokbot.app.data.model.AutomationWebhookCredential
import dev.rokbot.app.data.model.WebhookLogsResponse
import dev.rokbot.app.data.model.WebhookTestResponse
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

class Round4TrackCUnitTest {

    @After
    fun tearDown() {
        AudioBubbleCoordinator.resetForTest()
    }

    @Test
    fun `C1 decodes direct and wrapped BotToolPermissions responses cleanly`() {
        val directRaw = """
            {
              "agentId": "bot-alpha",
              "defaultLevel": "ask",
              "tools": {"exec": "deny", "cua_click": "allow"},
              "connectors": {"github": "allow"},
              "updatedAtMs": 1734451200000
            }
        """.trimIndent()
        val direct = HostApiService.decodeBotToolPermissionsResponse(directRaw, fallbackAgentId = "fallback")
        assertNotNull(direct)
        assertEquals("bot-alpha", direct!!.agentId)
        assertEquals("ask", direct.defaultLevel)
        assertEquals("deny", direct.tools["exec"])
        assertEquals("allow", direct.tools["cua_click"])
        assertEquals("allow", direct.connectors["github"])

        val wrappedRaw = """
            {
              "ok": true,
              "permissions": {
                "defaultLevel": "deny",
                "tools": {"box_exec": "ask"},
                "connectors": {}
              }
            }
        """.trimIndent()
        val wrapped = HostApiService.decodeBotToolPermissionsResponse(wrappedRaw, fallbackAgentId = "bot-beta")
        assertNotNull(wrapped)
        assertEquals("bot-beta", wrapped!!.agentId)
        assertEquals("deny", wrapped.defaultLevel)
        assertEquals("ask", wrapped.tools["box_exec"])

        val rejected = HostApiService.decodeBotToolPermissionsResponse("""{"ok":false}""", fallbackAgentId = "bot-beta")
        assertNull(rejected)
    }

    @Test
    fun `C2 AutomationWebhookCredential resolves webhookId id and URL fallback`() {
        val primary = AutomationWebhookCredential(id = "wh_legacy", webhookId = "wh_primary")
        assertEquals("wh_primary", primary.resolvedWebhookId)

        val fallbackId = AutomationWebhookCredential(id = "wh_only_id", webhookId = "")
        assertEquals("wh_only_id", fallbackId.resolvedWebhookId)

        val fromUrl = AutomationWebhookCredential(
            webhookUrl = "https://127.0.0.1:4193/local/webhooks/wh_from_url?foo=bar"
        )
        assertEquals("wh_from_url", resolveWebhookIdForCredential(fromUrl))

        assertEquals(
            "wh_abc123",
            resolveWebhookIdForCredential(AutomationWebhookCredential(webhookUrl = "/webhooks/trigger/wh_abc123?token=1#frag"))
        )
        assertEquals(
            "wh_hook1",
            resolveWebhookIdForCredential(AutomationWebhookCredential(webhookUrl = "https://host/hooks/v1/wh_hook1"))
        )
        assertEquals(
            "wh_auto1",
            resolveWebhookIdForCredential(AutomationWebhookCredential(webhookUrl = "https://host/automations/webhook/wh_auto1"))
        )
        assertEquals(
            "",
            resolveWebhookIdForCredential(AutomationWebhookCredential(webhookUrl = "/webhooks/trigger"))
        )
    }

    @Test
    fun `C2 parseWebhookTestError maps 409 conflict and JSON error bodies clearly`() {
        val pausedErr = HostHttpException(409, "routine is paused")
        val enPaused = parseWebhookTestError(pausedErr, isZh = false)
        assertTrue(enPaused.contains("paused", ignoreCase = true))
        assertTrue(enPaused.contains("409"))

        val jsonDisabledErr = HostHttpException(409, """{"ok":false,"error":"webhook is disabled"}""")
        val zhDisabled = parseWebhookTestError(jsonDisabledErr, isZh = true)
        assertTrue(zhDisabled.contains("webhook is disabled"))

        val notFoundErr = HostHttpException(404, "Not found")
        assertTrue(parseWebhookTestError(notFoundErr, isZh = false).contains("404"))
    }

    @Test
    fun `C2 decodes WebhookTestResponse and WebhookLogsResponse payloads`() {
        val testRaw = """
            {
              "ok": true,
              "delivery": {
                "id": "del_1",
                "webhookId": "wh_1",
                "statusCode": 200,
                "ok": true,
                "latencyMs": 18
              }
            }
        """.trimIndent()
        val testRes = HostEventDecoder.json.decodeFromString<WebhookTestResponse>(testRaw)
        assertTrue(testRes.ok)
        assertEquals(200, testRes.delivery?.statusCode)
        assertEquals(18L, testRes.delivery?.latencyMs)

        val logsRaw = """
            {
              "ok": true,
              "logs": [
                {
                  "id": "log_1",
                  "webhookId": "wh_1",
                  "statusCode": 409,
                  "ok": false,
                  "latencyMs": 4,
                  "error": "routine is paused",
                  "payloadJson": "{\"test\":true}",
                  "receivedAtMs": 1734451200000
                }
              ]
            }
        """.trimIndent()
        val logsRes = HostEventDecoder.json.decodeFromString<WebhookLogsResponse>(logsRaw)
        assertEquals(1, logsRes.logs.size)
        assertFalse(logsRes.logs.first().ok)
        assertEquals(409, logsRes.logs.first().statusCode)
        assertEquals("routine is paused", logsRes.logs.first().error)
        assertEquals("{\"test\":true}", logsRes.logs.first().payloadJson)
    }

    @Test
    fun `C3 AudioBubbleCoordinator enforces single-active playback and sequential auto-advance`() {
        val events = mutableListOf<String>()
        AudioBubbleCoordinator.register(
            memoKey = "m1",
            onStart = { events += "start:m1" },
            onPause = { events += "pause:m1" }
        )
        AudioBubbleCoordinator.register(
            memoKey = "m2",
            onStart = { events += "start:m2" },
            onPause = { events += "pause:m2" }
        )
        AudioBubbleCoordinator.register(
            memoKey = "m3",
            onStart = { events += "start:m3" },
            onPause = { events += "pause:m3" }
        )

        AudioBubbleCoordinator.activate("m1")
        assertEquals("m1", AudioBubbleCoordinator.activeMemoKey.value)

        // Starting m2 pauses m1 automatically
        AudioBubbleCoordinator.activate("m2")
        assertEquals(listOf("pause:m1"), events)
        assertEquals("m2", AudioBubbleCoordinator.activeMemoKey.value)

        // Ending while auto-advance is off clears active without starting m3
        assertFalse(AudioBubbleCoordinator.onPlaybackEnded("m2"))
        assertNull(AudioBubbleCoordinator.activeMemoKey.value)

        // Ending m2 with auto-advance enabled starts m3
        AudioBubbleCoordinator.setAutoAdvanceEnabled(true)
        AudioBubbleCoordinator.activate("m2")
        assertTrue(AudioBubbleCoordinator.onPlaybackEnded("m2"))
        assertEquals("m3", AudioBubbleCoordinator.activeMemoKey.value)
        assertTrue("start:m3" in events)

        // Ending last item m3 does not wrap or crash
        assertFalse(AudioBubbleCoordinator.onPlaybackEnded("m3"))
        assertNull(AudioBubbleCoordinator.activeMemoKey.value)
    }

    @Test
    fun `C3b AudioBubbleCoordinator claimAutoPlayIfIdle enforces enabled and single-active guards`() {
        AudioBubbleCoordinator.resetForTest()

        // Disabled -> never claims
        assertFalse(AudioBubbleCoordinator.claimAutoPlayIfIdle("s1"))
        assertNull(AudioBubbleCoordinator.activeMemoKey.value)

        // Enabled & idle -> first claim succeeds and sets active/lastInteracted
        AudioBubbleCoordinator.setAutoAdvanceEnabled(true)
        assertTrue(AudioBubbleCoordinator.claimAutoPlayIfIdle("s1"))
        assertEquals("s1", AudioBubbleCoordinator.activeMemoKey.value)
        assertEquals("s1", AudioBubbleCoordinator.lastInteractedMemoKey.value)

        // Second simultaneous claim while s1 is active fails without disturbing s1
        assertFalse(AudioBubbleCoordinator.claimAutoPlayIfIdle("s2"))
        assertEquals("s1", AudioBubbleCoordinator.activeMemoKey.value)

        // Finishing s1 clears active so a later claim can succeed
        assertFalse(AudioBubbleCoordinator.onPlaybackEnded("s1"))
        assertNull(AudioBubbleCoordinator.activeMemoKey.value)
        assertTrue(AudioBubbleCoordinator.claimAutoPlayIfIdle("s2"))
        assertEquals("s2", AudioBubbleCoordinator.activeMemoKey.value)
    }

    @Test
    fun `C4 decodes AgentDraftResponse flat and wrapped envelopes`() {
        val flat = HostEventDecoder.json.decodeFromString<AgentDraftResponse>(
            """{"ok":true,"agentId":"bot-1","text":"draft hello","replyTo":"entry-9","updatedAtMs":1734451200123}"""
        )
        assertTrue(flat.ok)
        assertEquals("draft hello", flat.resolvedText())
        assertEquals("entry-9", flat.resolvedReplyTo())
        assertEquals(1734451200123L, flat.resolvedUpdatedAtMs())

        val wrapped = HostEventDecoder.json.decodeFromString<AgentDraftResponse>(
            """{"ok":true,"draft":{"agentId":"bot-2","text":"from laptop","replyTo":null,"updatedAtMs":999}}"""
        )
        assertEquals("from laptop", wrapped.resolvedText())
        assertNull(wrapped.resolvedReplyTo())
        assertEquals(999L, wrapped.resolvedUpdatedAtMs())
    }
}
