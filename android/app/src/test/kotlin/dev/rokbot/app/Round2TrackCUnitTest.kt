package dev.rokbot.app

import dev.rokbot.app.data.model.ActivityInboxResponse
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.VoiceCallNudgeEvent
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.ui.chat.MarkdownBlock
import dev.rokbot.app.ui.chat.TableAlign
import dev.rokbot.app.ui.chat.VoiceCallSessionController
import dev.rokbot.app.ui.chat.buildSandboxedPreviewHtml
import dev.rokbot.app.ui.chat.formatTableAsCsv
import dev.rokbot.app.ui.chat.shouldShowVoiceCallNudge
import kotlinx.serialization.decodeFromString
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class Round2TrackCUnitTest {

    private val json = HostEventDecoder.json

    @Test
    fun `decodes ActivityInboxResponse with routine payload`() {
        val raw = """
            {
              "ok": true,
              "unreadCount": 1,
              "items": [
                {
                  "id": "act-101",
                  "userId": "u1",
                  "agentId": "bot-alpha",
                  "kind": "automation-failed",
                  "title": "Morning Digest failed",
                  "body": "Timeout contacting upstream RSS",
                  "status": "unread",
                  "payload": {"automationId": "auto-9"},
                  "createdAtMs": 1734400000000,
                  "updatedAtMs": 1734400001000
                }
              ]
            }
        """.trimIndent()
        val res = json.decodeFromString<ActivityInboxResponse>(raw)
        assertEquals(1, res.unreadCount)
        assertEquals(1, res.items.size)
        assertEquals("auto-9", res.items.first().payload?.get("automationId")?.jsonPrimitive?.contentOrNull)
    }

    @Test
    fun `shouldShowVoiceCallNudge suppresses active agent call or matching callId`() {
        val nudge = VoiceCallNudgeEvent(
            agentId = "bot-1",
            callId = "call-42",
            reason = "transfer",
            label = "Join Voice Call"
        )
        assertTrue(shouldShowVoiceCallNudge(nudge, currentAgentId = "bot-1", isVoiceCallActiveForAgent = false, activeCallId = null))
        assertFalse(shouldShowVoiceCallNudge(nudge, currentAgentId = "bot-2", isVoiceCallActiveForAgent = false, activeCallId = null))
        assertFalse(shouldShowVoiceCallNudge(nudge, currentAgentId = "bot-1", isVoiceCallActiveForAgent = true, activeCallId = null))
        assertFalse(shouldShowVoiceCallNudge(nudge, currentAgentId = "bot-1", isVoiceCallActiveForAgent = false, activeCallId = "call-42"))
        assertFalse(shouldShowVoiceCallNudge(null, currentAgentId = "bot-1", isVoiceCallActiveForAgent = false, activeCallId = null))
    }

    @Test
    fun `sandboxed preview html includes strict CSP and no script tags`() {
        val svgHtml = buildSandboxedPreviewHtml("<svg><circle cx='10' cy='10' r='5'/></svg>", isSvg = true, isDark = true)
        assertTrue(svgHtml.contains("Content-Security-Policy"))
        assertTrue(svgHtml.contains("default-src 'none'"))
        assertFalse(svgHtml.contains("<script", ignoreCase = true))

        val table = MarkdownBlock.Table(
            headers = listOf("Model", "Auth"),
            alignments = listOf(TableAlign.LEFT, TableAlign.LEFT),
            rows = listOf(listOf("GPT-5.4", "OAuth"))
        )
        val csv = formatTableAsCsv(table)
        assertTrue(csv.contains("Model,Auth"))
        assertTrue(csv.contains("GPT-5.4,OAuth"))
    }

    @Test
    fun `VoiceCallSessionController tracks activeCallId across start, transfer, and end`() {
        val controller = VoiceCallSessionController()
        assertNull(controller.activeCallId)

        val botA = AgentSummary(id = "bot-a", name = "Bot A")
        val botB = AgentSummary(id = "bot-b", name = "Bot B")

        controller.startOrExpandCall(botA, listOf(botA, botB), null, callId = "call-100")
        assertEquals("call-100", controller.activeCallId)
        assertTrue(controller.isCallActiveFor("bot-a"))

        val nudge = VoiceCallNudgeEvent(agentId = "bot-b", callId = "call-100", reason = "transfer", label = "Join")
        assertFalse(
            shouldShowVoiceCallNudge(
                nudge = nudge,
                currentAgentId = "bot-b",
                isVoiceCallActiveForAgent = controller.isCallActiveFor("bot-b"),
                activeCallId = controller.activeCallId
            )
        )

        controller.updateTransferredAgent(botB)
        assertEquals("bot-b", controller.activeAgent?.id)
        assertEquals("call-100", controller.activeCallId)

        controller.updateTransferredAgent(botB, newCallId = "call-200")
        assertEquals("call-200", controller.activeCallId)

        controller.hangup()
        assertNull(controller.activeCallId)
        assertNull(controller.activeAgent)

        // Auto-generates non-blank callId when omitted
        controller.startOrExpandCall(botA, listOf(botA), null)
        assertNotNull(controller.activeCallId)
        assertTrue(controller.activeCallId!!.isNotBlank())
        controller.clearSession()
        assertNull(controller.activeCallId)
    }
}
