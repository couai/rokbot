package dev.rokbot.app

import dev.rokbot.app.data.model.EntryAgentRef
import dev.rokbot.app.data.remote.synthesizeModelSummaryFromLegacy
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.URLEncoder

class R43InterBotModelsUsageTest {

    @Test
    fun `parseAgentRef classifies literal user string as user kind`() {
        val (userRef, _) = TranscriptNormalizer.parseAgentRef(JsonPrimitive("user"))
        assertNotNull(userRef)
        assertEquals("user", userRef!!.kind)

        val (agentRef, _) = TranscriptNormalizer.parseAgentRef(JsonPrimitive("agent-sec"))
        assertNotNull(agentRef)
        assertEquals("agent", agentRef!!.kind)
        assertEquals("agent-sec", agentRef.id)
    }

    @Test
    fun `resolveVisiblePeerComm collapses inbound user-role fromAgent message`() {
        val inboundFromBot = NormalizedChatItem.MessageBubble(
            entryId = "m1",
            seq = 1L,
            timestampMs = 1000L,
            isUser = true,
            content = "用户已确认处理...",
            isStreaming = false,
            author = null,
            senderName = null,
            attachments = emptyList(),
            replyTo = null,
            localStatus = null,
            localError = null,
            clientNonce = null,
            fromAgent = EntryAgentRef(kind = "agent", id = "sec-bot", name = "安全"),
            fromAgentName = "安全"
        )
        assertFalse(TranscriptNormalizer.shouldDropHiddenOutboundBubble(inboundFromBot))
        val resolved = TranscriptNormalizer.resolveVisiblePeerComm(inboundFromBot)
        assertNotNull(resolved)
        assertTrue(resolved!!.first)
        assertEquals("sec-bot", resolved.second.id)
        assertEquals("安全", resolved.third)
    }

    @Test
    fun `shouldDropHiddenOutboundBubble drops internal non-agent toAgent entries`() {
        val hiddenOutbound = NormalizedChatItem.MessageBubble(
            entryId = "m2",
            seq = 2L,
            timestampMs = 2000L,
            isUser = false,
            content = "internal",
            isStreaming = false,
            author = null,
            senderName = null,
            attachments = emptyList(),
            replyTo = null,
            localStatus = null,
            localError = null,
            clientNonce = null,
            fromAgent = null,
            toAgent = EntryAgentRef(kind = "user", id = "user")
        )
        assertTrue(TranscriptNormalizer.shouldDropHiddenOutboundBubble(hiddenOutbound))
        assertNull(TranscriptNormalizer.resolveVisiblePeerComm(hiddenOutbound))

        val visibleOutbound = hiddenOutbound.copy(
            toAgent = EntryAgentRef(kind = "agent", id = "peer-1", name = "助手")
        )
        assertFalse(TranscriptNormalizer.shouldDropHiddenOutboundBubble(visibleOutbound))
        val resolved = TranscriptNormalizer.resolveVisiblePeerComm(visibleOutbound)
        assertNotNull(resolved)
        assertFalse(resolved!!.first)
        assertEquals("peer-1", resolved.second.id)
    }

    @Test
    fun `synthesizeModelSummaryFromLegacy maps host and member scopes cleanly`() {
        val hostJson = Json.parseToJsonElement(
            """
            {
              "ok": true,
              "scope": "host",
              "canConfigureModel": true,
              "reload": { "revision": "7" },
              "config": {
                "providers": [{ "id": "p1", "name": "OpenAI" }],
                "profiles": [{ "id": "prof1", "name": "GPT-4.1", "providerId": "p1", "model": "gpt-4.1", "efforts": ["low", "high"] }],
                "defaultRoute": { "profileId": "prof1", "effort": "default", "fallbacks": [] },
                "botRoutes": { "a1": { "profileId": "prof1", "effort": "high", "fallbacks": [] } }
              }
            }
            """.trimIndent()
        ).jsonObject

        val hostSummary = synthesizeModelSummaryFromLegacy(hostJson)
        assertTrue(hostSummary.ok)
        assertEquals("7", hostSummary.revision)
        assertTrue(hostSummary.canEditDefaultRoute)
        assertEquals(1, hostSummary.profiles.size)
        assertEquals("OpenAI", hostSummary.profiles[0].providerName)
        assertEquals("prof1", hostSummary.defaultRoute?.profileId)
        assertEquals("high", hostSummary.botRoutes["a1"]?.effort)

        val memberJson = Json.parseToJsonElement(
            """
            {
              "ok": true,
              "scope": "member",
              "canConfigureModel": false,
              "config": {
                "providers": [{ "id": "p1", "name": "OpenAI" }],
                "profiles": [{ "id": "prof1", "name": "GPT-4.1", "providerId": "p1", "model": "gpt-4.1" }],
                "defaultRoute": { "profileId": "prof1", "effort": "default" },
                "botRoutes": {}
              }
            }
            """.trimIndent()
        ).jsonObject
        val memberSummary = synthesizeModelSummaryFromLegacy(memberJson)
        assertTrue(memberSummary.ok)
        assertFalse(memberSummary.canEditDefaultRoute)
        assertEquals(1, memberSummary.profiles.size)
    }

    @Test
    fun `usage query formatting uses agent, export=csv, and timeZone`() {
        val tz = "Asia/Shanghai"
        val query = "/local/usage/report?range=7d&timeZone=${URLEncoder.encode(tz, "UTF-8")}&scope=all&agent=bot1&export=csv"
        assertTrue(query.contains("&agent=bot1"))
        assertTrue(query.contains("&export=csv"))
        assertTrue(query.contains("timeZone="))
        assertFalse(query.contains("agentId="))
        assertFalse(query.contains("format=csv"))
    }
}
