import Foundation
import Testing
@testable import RokBotCore

@Suite("Approval Resolution Legacy Host Compatibility")
struct ApprovalResolutionLegacyCompatTests {
    @Test("normalise preserves approval.requestId and falls back to approval.summary as title")
    func normalisesLegacyAutoReviewApproval() throws {
        let raw: JSONValue = .object([
            "kind": .string("send-message"),
            "id": .string("entry-101"),
            "seq": .number(10),
            "timestampMs": .number(1_700_000_000_000),
            "message": .object([
                "type": .string("auto-review-approval"),
                "approval": .object([
                    "requestId": .string("req-uuid-999"),
                    "status": .string("pending"),
                    "summary": .string("Download proxy core"),
                    "reason": .string("Needs manual review"),
                ]),
            ]),
        ])

        let entry = try #require(TranscriptNormaliser.normalise(raw, nowMs: 1_700_000_001_000))
        let apr = try #require(entry.approval)
        #expect(entry.id == "entry-101")
        #expect(apr.requestId == "req-uuid-999")
        #expect(apr.title == "Download proxy core")
        #expect(apr.approvalType == "auto-review-approval")
    }

    @Test("buildResolveApprovalRPC sends dual-compatible requestId, decision, and resolution")
    func buildResolveApprovalRPCAllTypes() {
        let autoAllow = RokBotHTTPClient.buildResolveApprovalRPC(
            agentId: "bot-1",
            entryId: "entry-1",
            approvalType: "auto-review-approval",
            decision: "allow-once",
            requestId: "req-1"
        )
        #expect(autoAllow.method == "resolveAutoReviewApproval")
        #expect(autoAllow.args["requestId"]?.string == "req-1")
        #expect(autoAllow.args["decision"]?.string == "allow")
        #expect(autoAllow.args["resolution"]?.string == "approved")

        let autoAlways = RokBotHTTPClient.buildResolveApprovalRPC(
            agentId: "bot-1",
            entryId: "entry-1",
            approvalType: "auto-review-approval",
            decision: "always",
            requestId: "req-1"
        )
        #expect(autoAlways.args["resolution"]?.string == "always")

        let localAllow = RokBotHTTPClient.buildResolveApprovalRPC(
            agentId: "bot-1",
            entryId: "entry-2",
            approvalType: "local-tool-permission",
            decision: "allow",
            requestId: "ask-2"
        )
        #expect(localAllow.method == "resolveLocalToolPermission")
        #expect(localAllow.args["requestId"]?.string == "ask-2")
        #expect(localAllow.args["decision"]?.string == "allow-once")
        #expect(localAllow.args["resolution"]?.string == "allow-once")

        let connAlways = RokBotHTTPClient.buildResolveApprovalRPC(
            agentId: "bot-1",
            entryId: "entry-3",
            approvalType: "connector-grant",
            decision: "always",
            requestId: "grant-3"
        )
        #expect(connAlways.method == "resolveConnectorGrant")
        #expect(connAlways.args["resolution"]?.string == "always_this_bot")

        let connDeny = RokBotHTTPClient.buildResolveApprovalRPC(
            agentId: "bot-1",
            entryId: "entry-3",
            approvalType: "connector-grant",
            decision: "deny",
            requestId: "grant-3"
        )
        #expect(connDeny.args["resolution"]?.string == "skipped")

        let vcDeny = RokBotHTTPClient.buildResolveApprovalRPC(
            agentId: "bot-1",
            entryId: "entry-4",
            approvalType: "virtual-card-approval",
            decision: "deny",
            requestId: "vc-4"
        )
        #expect(vcDeny.method == "resolveVirtualCardApproval")
        #expect(vcDeny.args["resolution"]?.string == "denied")

        let credDeny = RokBotHTTPClient.buildResolveApprovalRPC(
            agentId: "bot-1",
            entryId: "entry-5",
            approvalType: "credential-request",
            decision: "deny",
            requestId: "cred-5"
        )
        #expect(credDeny.method == "resolveCredentialRequest")
        #expect(credDeny.args["resolution"]?.string == "denied")

        let fallback = RokBotHTTPClient.buildResolveApprovalRPC(
            agentId: "bot-1",
            entryId: "entry-fb",
            approvalType: "auto-review-approval",
            decision: "allow-once",
            requestId: "   "
        )
        #expect(fallback.args["requestId"]?.string == "entry-fb")
    }

    @Test("normalise preserves worker approval source metadata")
    func normalisesWorkerApprovalSource() throws {
        let raw: JSONValue = .object([
            "kind": .string("send-message"),
            "id": .string("entry-worker-1"),
            "seq": .number(12),
            "timestampMs": .number(1_700_000_000_000),
            "message": .object([
                "type": .string("auto-review-approval"),
                "approval": .object([
                    "requestId": .string("req-w-1"),
                    "status": .string("pending"),
                    "title": .string("Approve box_exec"),
                    "subtitle": .string("[Worker: generalPurpose · Clean build dir] Requires approval"),
                    "command": .string("rm -rf build/"),
                    "source": .object([
                        "kind": .string("worker"),
                        "subagentId": .string("sub-1"),
                        "subagentType": .string("generalPurpose"),
                        "taskSummary": .string("Clean build dir"),
                    ]),
                ]),
            ]),
        ])

        let entry = try #require(TranscriptNormaliser.normalise(raw, nowMs: 1_700_000_001_000))
        let apr = try #require(entry.approval)
        #expect(apr.source?.kind == "worker")
        #expect(apr.source?.subagentId == "sub-1")
        #expect(apr.source?.subagentType == "generalPurpose")
        #expect(apr.source?.taskSummary == "Clean build dir")
        #expect(apr.subtitle == "[Worker: generalPurpose · Clean build dir] Requires approval")
    }
}
