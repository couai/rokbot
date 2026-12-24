package dev.rokbot.app.data.repo

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.HostSettings
import dev.rokbot.app.data.model.PendingAction
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventDecoder
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import kotlinx.serialization.json.putJsonObject
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class RepositorySerializationAndNormalizerTest {

    @Test
    fun groupsAgentsByPriorityAndPins() {
        val agents = listOf(
            AgentSummary(id = "r1", name = "Read1", lastMessageAt = 100),
            AgentSummary(id = "r2", name = "Read2Pinned", lastMessageAt = 50),
            AgentSummary(id = "u1", name = "Unread", hasUnread = true, unreadCount = 2, lastMessageAt = 200),
            AgentSummary(id = "run1", name = "Running", isRunning = true, lastMessageAt = 300),
            AgentSummary(id = "p1", name = "Pending", pendingAction = PendingAction("approval", 400, "e1"), isRunning = true),
            AgentSummary(id = "hid", name = "Hidden", isHiddenFromSidebar = true)
        )
        val grouped = TranscriptNormalizer.groupAgents(agents, pinnedIds = listOf("r2"))
        assertEquals(listOf("p1"), grouped.pending.map { it.id })
        assertEquals(listOf("run1"), grouped.running.map { it.id })
        assertEquals(listOf("u1"), grouped.unread.map { it.id })
        assertEquals(listOf("r2", "r1"), grouped.read.map { it.id })
    }

    @Test
    fun normalizesToolCallsApprovalsWidgetsAndFiltersInvisibleKinds() {
        val entries = listOf(
            TranscriptEntry(kind = "turn-started", id = "ts1", seq = 1),
            TranscriptEntry(kind = "message", id = "sys", seq = 2, role = "system", content = "secret"),
            TranscriptEntry(kind = "message", id = "br", seq = 3, role = "user", content = "old", branched = true),
            TranscriptEntry(kind = "message", id = "vc", seq = 4, role = "user", content = "hi", channel = "voice:1"),
            TranscriptEntry(kind = "message", id = "u1", seq = 5, role = "user", content = "run ls", timestampMs = 1000L),
            TranscriptEntry(kind = "tool-call", id = "tc1", seq = 6, toolCallId = "call_1", name = "bash", input = JsonPrimitive("ls")),
            TranscriptEntry(kind = "tool-result", id = "tr1", seq = 7, toolCallId = "call_1", output = JsonPrimitive("ok")),
            TranscriptEntry(
                kind = "send-message",
                id = "ap1",
                seq = 8,
                timestampMs = 2000L,
                message = buildJsonObject {
                    put("type", "local-tool-permission")
                    put("title", "Allow bash")
                    putJsonObject("ask") {
                        put("status", "pending")
                        put("expiresAtMs", 9_999_999_999_999L)
                    }
                }
            ),
            TranscriptEntry(
                kind = "send-message",
                id = "w1",
                seq = 9,
                timestampMs = 3000L,
                message = buildJsonObject {
                    put("type", "widget")
                    putJsonObject("widget") { put("prompt", "Pick one") }
                }
            ),
            TranscriptEntry(kind = "future-unknown-kind", id = "unk1", seq = 10)
        )

        val normalized = TranscriptNormalizer.normalizeTranscript(entries, nowMs = 5000L)
        assertEquals(4, normalized.size)
        assertTrue(normalized[0] is NormalizedChatItem.MessageBubble)
        assertTrue(normalized[1] is NormalizedChatItem.ToolGroup)
        assertEquals("done", (normalized[1] as NormalizedChatItem.ToolGroup).items.first().status)
        assertTrue(normalized[2] is NormalizedChatItem.ApprovalCard)
        assertEquals("pending", (normalized[2] as NormalizedChatItem.ApprovalCard).status)
        assertTrue(normalized[3] is NormalizedChatItem.FormCard)

        val pending = TranscriptNormalizer.computePendingAction(entries, nowMs = 5000L)
        assertEquals("question", pending?.kind)
        assertEquals("w1", pending?.entryId)
    }

    @Test
    fun serializesHostSettingsAndParsesErrorEnvelopes() {
        val json = HostEventDecoder.json
        val settings = HostSettings(
            localToolPermission = "always",
            pinnedAgentIds = listOf("main"),
            userTimeZone = "Asia/Shanghai",
            userTimeZoneOverride = true
        )
        val encoded = json.encodeToString(settings)
        val decoded = json.decodeFromString<HostSettings>(encoded)
        assertEquals("always", decoded.localToolPermission)
        assertEquals(listOf("main"), decoded.pinnedAgentIds)
        assertTrue(decoded.userTimeZoneOverride)

        val ctx = ApplicationProvider.getApplicationContext<Context>()
        val api = HostApiService(ctx, OkHttpClient())
        assertEquals("bad token", api.parseErrorMessage(401, """{"error":"bad token"}"""))
        assertEquals("avatar failed", api.parseErrorMessage(400, """{"error":{"error":"avatar failed"}}"""))
        assertEquals("fallback msg", api.parseErrorMessage(500, """{"message":"fallback msg"}"""))
    }
}
