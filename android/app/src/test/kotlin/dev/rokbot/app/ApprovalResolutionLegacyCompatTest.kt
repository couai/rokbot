package dev.rokbot.app

import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.remote.buildResolveApprovalRpc
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ApprovalResolutionLegacyCompatTest {

    @Test
    fun normalizesLegacyAutoReviewApprovalRequestIdAndSummary() {
        val entry = TranscriptEntry(
            kind = "send-message",
            id = "entry-101",
            seq = 10L,
            timestampMs = 1_700_000_000_000L,
            message = buildJsonObject {
                put("type", "auto-review-approval")
                put("approval", buildJsonObject {
                    put("requestId", "req-uuid-999")
                    put("status", "pending")
                    put("summary", "Download proxy core")
                    put("reason", "An error occured while classifying this action.")
                    put("command", "curl -sS https://example.com")
                })
            }
        )

        val items = TranscriptNormalizer.normalizeTranscript(listOf(entry), nowMs = 1_700_000_001_000L)
        assertEquals(1, items.size)
        val card = items.first()
        assertTrue(card is NormalizedChatItem.ApprovalCard)
        card as NormalizedChatItem.ApprovalCard
        assertEquals("entry-101", card.entryId)
        assertEquals("req-uuid-999", card.requestId)
        assertEquals("Download proxy core", card.title)
        assertEquals("auto-review-approval", card.approvalType)
    }

    @Test
    fun normalizesLegacyLocalToolPermissionAskRequestId() {
        val entry = TranscriptEntry(
            kind = "send-message",
            id = "entry-202",
            seq = 11L,
            timestampMs = 1_700_000_000_000L,
            message = buildJsonObject {
                put("type", "local-tool-permission")
                put("ask", buildJsonObject {
                    put("requestId", "ask-uuid-202")
                    put("status", "pending")
                    put("toolName", "run-command")
                    put("command", "ls -la")
                })
            }
        )

        val items = TranscriptNormalizer.normalizeTranscript(listOf(entry), nowMs = 1_700_000_001_000L)
        val card = items.first() as NormalizedChatItem.ApprovalCard
        assertEquals("ask-uuid-202", card.requestId)
        assertEquals("run-command", card.title)
    }

    @Test
    fun buildsDualCompatibleApprovalRpcForAllTypes() {
        // auto-review-approval
        val (m1, p1) = buildResolveApprovalRpc(
            agentId = "bot-1",
            entryId = "entry-1",
            approvalType = "auto-review-approval",
            decision = "allow-once",
            requestId = "req-1"
        )
        assertEquals("resolveAutoReviewApproval", m1)
        assertEquals("bot-1", p1["agentId"]?.jsonPrimitive?.content)
        assertEquals("entry-1", p1["entryId"]?.jsonPrimitive?.content)
        assertEquals("req-1", p1["requestId"]?.jsonPrimitive?.content)
        assertEquals("allow", p1["decision"]?.jsonPrimitive?.content)
        assertEquals("approved", p1["resolution"]?.jsonPrimitive?.content)

        val (_, p1Always) = buildResolveApprovalRpc("bot-1", "entry-1", "auto-review-approval", "always", "req-1")
        assertEquals("always", p1Always["decision"]?.jsonPrimitive?.content)
        assertEquals("always", p1Always["resolution"]?.jsonPrimitive?.content)

        val (_, p1Deny) = buildResolveApprovalRpc("bot-1", "entry-1", "auto-review-approval", "deny", "req-1")
        assertEquals("deny", p1Deny["decision"]?.jsonPrimitive?.content)
        assertEquals("denied", p1Deny["resolution"]?.jsonPrimitive?.content)

        // local-tool-permission
        val (m2, p2) = buildResolveApprovalRpc("bot-1", "entry-2", "local-tool-permission", "allow", "ask-2")
        assertEquals("resolveLocalToolPermission", m2)
        assertEquals("ask-2", p2["requestId"]?.jsonPrimitive?.content)
        assertEquals("allow-once", p2["decision"]?.jsonPrimitive?.content)
        assertEquals("allow-once", p2["resolution"]?.jsonPrimitive?.content)

        // connector-grant
        val (m3, p3) = buildResolveApprovalRpc("bot-1", "entry-3", "connector-grant", "always", "grant-3")
        assertEquals("resolveConnectorGrant", m3)
        assertEquals("grant-3", p3["requestId"]?.jsonPrimitive?.content)
        assertEquals("always_this_bot", p3["resolution"]?.jsonPrimitive?.content)

        val (_, p3Deny) = buildResolveApprovalRpc("bot-1", "entry-3", "connector-grant", "deny", "grant-3")
        assertEquals("skipped", p3Deny["resolution"]?.jsonPrimitive?.content)

        // virtual-card-approval
        val (m4, p4) = buildResolveApprovalRpc("bot-1", "entry-4", "virtual-card-approval", "allow", "vc-4")
        assertEquals("resolveVirtualCardApproval", m4)
        assertEquals("vc-4", p4["requestId"]?.jsonPrimitive?.content)
        assertEquals("approved", p4["resolution"]?.jsonPrimitive?.content)

        // credential-request
        val (m5, p5) = buildResolveApprovalRpc("bot-1", "entry-5", "credential-request", "deny", "cred-5")
        assertEquals("resolveCredentialRequest", m5)
        assertEquals("cred-5", p5["requestId"]?.jsonPrimitive?.content)
        assertEquals("denied", p5["resolution"]?.jsonPrimitive?.content)

        // fallback when requestId is blank
        val (_, pFallback) = buildResolveApprovalRpc("bot-1", "entry-fb", "auto-review-approval", "allow-once", "  ")
        assertEquals("entry-fb", pFallback["requestId"]?.jsonPrimitive?.content)
    }

    @Test
    fun parsesWorkerSourceMetadataOnApprovalCards() {
        val entry = TranscriptEntry(
            kind = "send-message",
            id = "entry-worker-1",
            seq = 12L,
            timestampMs = 1_700_000_000_000L,
            message = buildJsonObject {
                put("type", "auto-review-approval")
                put("approval", buildJsonObject {
                    put("requestId", "req-w-1")
                    put("status", "pending")
                    put("title", "Approve box_exec")
                    put("subtitle", "[Worker: generalPurpose · Clean build dir] Requires approval")
                    put("command", "rm -rf build/")
                    put("source", buildJsonObject {
                        put("kind", "worker")
                        put("subagentId", "sub-1")
                        put("subagentType", "generalPurpose")
                        put("taskSummary", "Clean build dir")
                    })
                })
            }
        )
        val items = TranscriptNormalizer.normalizeTranscript(listOf(entry), nowMs = 1_700_000_001_000L)
        val card = items.first() as NormalizedChatItem.ApprovalCard
        assertEquals("worker", card.source?.kind)
        assertEquals("sub-1", card.source?.subagentId)
        assertEquals("generalPurpose", card.source?.subagentType)
        assertEquals("Clean build dir", card.source?.taskSummary)
        assertEquals("[Worker: generalPurpose · Clean build dir] Requires approval", card.subtitle)
    }
}
