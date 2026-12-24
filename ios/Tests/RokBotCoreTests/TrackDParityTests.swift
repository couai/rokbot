import Foundation
import Testing
@testable import RokBotCore

private final class TrackDBox<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var _value: Value

    init(_ value: Value) {
        self._value = value
    }

    func get() -> Value {
        lock.lock()
        defer { lock.unlock() }
        return _value
    }

    func set(_ value: Value) {
        lock.lock()
        defer { lock.unlock() }
        _value = value
    }

    func modify(_ body: (inout Value) -> Void) {
        lock.lock()
        defer { lock.unlock() }
        body(&_value)
    }
}

@Suite("Track D R3 Multi-Platform UX Alignment Tests")
struct TrackDParityTests {
    @MainActor
    private func makeSession(
        handler: @escaping @Sendable (URLRequest) throws -> (Int, [String: String], Data)
    ) throws -> (AppSessionViewModel, MockTransport) {
        let transport = MockTransport(handler: handler)
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: String(repeating: "d", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        session.setPairedForTesting(true)
        return (session, transport)
    }

    @Test("D1: MarkdownBlockParser parses closed mermaid flowchart/sequence/state blocks and MarkdownCSVFormatter escapes RFC4180")
    func mermaidParsingAndCsvFormatting() {
        let flowchartMD = """
        Intro line

        ```mermaid
        flowchart LR
            A[Start] -->|valid| B{Check}
            B -. retry .-> A
            B --> C((Done))
        ```
        """
        let flowBlocks = MarkdownBlockParser.parse(flowchartMD)
        #expect(flowBlocks.count == 2)
        guard case .mermaid(_, _, let graph) = flowBlocks[1] else {
            Issue.record("Expected closed mermaid block")
            return
        }
        #expect(graph.kind == .flowchart)
        #expect(graph.direction == .leftToRight)
        #expect(graph.nodes.map(\.id) == ["A", "B", "C"])
        #expect(graph.nodes[0].label == "Start")
        #expect(graph.nodes[1].shape == .diamond)
        #expect(graph.nodes[2].shape == .circle)
        #expect(graph.edges.count == 3)
        #expect(graph.edges[0].label == "valid")
        #expect(graph.edges[1].isDashed == true)

        let seqMD = """
        ```mermaid
        sequenceDiagram
            participant U as User
            participant H as Host
            U->>H: Send prompt
            H-->>U: Stream SSE
        ```
        """
        let seqBlocks = MarkdownBlockParser.parse(seqMD)
        guard case .mermaid(_, _, let seqGraph) = seqBlocks[0] else {
            Issue.record("Expected sequence mermaid block")
            return
        }
        #expect(seqGraph.kind == .sequence)
        #expect(seqGraph.nodes.map(\.label) == ["User", "Host"])
        #expect(seqGraph.edges.count == 2)
        #expect(seqGraph.edges[0].label == "Send prompt")
        #expect(seqGraph.edges[1].isDashed == true)

        let unclosedMermaid = """
        ```mermaid
        flowchart TD
            A --> B
        """
        let streamingBlocks = MarkdownBlockParser.parse(unclosedMermaid)
        guard case .code(_, let lang, _, let isUnclosed) = streamingBlocks[0] else {
            Issue.record("Expected unclosed mermaid fence to remain .code while streaming")
            return
        }
        #expect(lang == "mermaid")
        #expect(isUnclosed == true)

        let csv = MarkdownCSVFormatter.formatCSV(
            headers: ["Name", "Summary"],
            rows: [["Alpha, Inc", #"Says "hi""#], ["Beta"]]
        )
        #expect(csv == "Name,Summary\n\"Alpha, Inc\",\"Says \"\"hi\"\"\"\nBeta,")
    }

    @Test("D2: voice-call-nudge sets banner and suppresses duplicate active-call nudges for matching agentId or callId")
    @MainActor
    func voiceCallNudgeAndDeduplication() async throws {
        let (session, _) = try makeSession { _ in (200, [:], Data("{}".utf8)) }

        // Incoming nudge when idle -> sets activeVoiceCallNudge
        await session.handleMainSSE(HostSSEEvent(
            id: "evt-nudge-1",
            channel: "voice-call-nudge",
            payload: .object([
                "agentId": .string("bot-alpha"),
                "callId": .string("call-42"),
                "reason": .string("handoff"),
                "label": .string("Bot Alpha is ready to talk"),
            ]),
            rawData: "{}"
        ))
        #expect(session.activeVoiceCallNudge?.agentId == "bot-alpha")
        #expect(session.activeVoiceCallNudge?.callId == "call-42")
        #expect(session.activeVoiceCallNudge?.label == "Bot Alpha is ready to talk")

        // Dismiss clears nudge
        session.dismissVoiceCallNudge()
        #expect(session.activeVoiceCallNudge == nil)

        // When already in active call with matching agentId or callId, nudge is suppressed
        session.voiceCall.setCallIdentityForTesting(agentId: "bot-alpha", callId: "call-42", state: .listening)
        await session.handleMainSSE(HostSSEEvent(
            id: "evt-nudge-2",
            channel: "voice-call-nudge",
            payload: .object(["agentId": .string("bot-alpha"), "callId": .string("call-99")]),
            rawData: "{}"
        ))
        #expect(session.activeVoiceCallNudge == nil)

        await session.handleMainSSE(HostSSEEvent(
            id: "evt-nudge-3",
            channel: "voice-call-nudge",
            payload: .object(["agentId": .string("bot-other"), "callId": .string("call-42")]),
            rawData: "{}"
        ))
        #expect(session.activeVoiceCallNudge == nil)
    }

    @Test("D3: ActivityInbox REST endpoints, SSE refresh, Resolve, Mark all read, and RerunFromCard")
    @MainActor
    func activityInboxAndRerunFromCard() async throws {
        let itemsJSON = TrackDBox(Data("""
        {
          "items": [
            {
              "id": "act-1",
              "userId": "u1",
              "agentId": "bot-alpha",
              "kind": "automation-failed",
              "title": "Nightly Build Failed",
              "body": "Exit code 1",
              "status": "unread",
              "payload": { "automationId": "auto-9" },
              "createdAtMs": 1000,
              "updatedAtMs": 1000
            }
          ]
        }
        """.utf8))

        let (session, transport) = try makeSession { req in
            let path = req.url?.path ?? ""
            switch path {
            case "/local/activity-inbox":
                return (200, [:], itemsJSON.get())
            case "/local/activity-inbox/read-all":
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            case "/local/activity-inbox/act-1/state":
                return (200, [:], Data("""
                {
                  "ok": true,
                  "item": {
                    "id": "act-1",
                    "userId": "u1",
                    "agentId": "bot-alpha",
                    "kind": "automation-failed",
                    "title": "Nightly Build Failed",
                    "body": "Exit code 1",
                    "status": "resolved",
                    "payload": { "automationId": "auto-9", "resolution": "done" },
                    "resolvedAtMs": 2000,
                    "createdAtMs": 1000,
                    "updatedAtMs": 2000
                  }
                }
                """.utf8))
            case "/local/automations/auto-9/rerun":
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            default:
                return (200, [:], Data("{}".utf8))
            }
        }

        // SSE activity-inbox triggers loadActivityInbox
        let beforeRev = session.activityInboxRevision
        await session.handleMainSSE(HostSSEEvent(
            id: "evt-act-1",
            channel: "activity-inbox",
            payload: .object(["action": .string("created"), "itemId": .string("act-1")]),
            rawData: "{}"
        ))
        for _ in 0..<25 {
            if session.activityInboxRevision > beforeRev { break }
            try? await Task.sleep(nanoseconds: 20_000_000)
        }
        #expect(session.activityInbox.count == 1)
        #expect(session.unreadActivityInboxCount == 1)
        #expect(session.activityInbox[0].canRerun == true)
        #expect(session.activityInbox[0].automationId == "auto-9")

        // Mark all read
        await session.markAllActivityInboxRead()
        #expect(session.unreadActivityInboxCount == 0)
        #expect(session.activityInbox[0].status == "read")

        // Resolve item
        await session.setActivityInboxState(id: "act-1", state: "resolved")
        #expect(session.activityInbox[0].isResolved == true)

        // RerunFromCard
        await session.rerunAutomationFromCard(automationId: "auto-9", agentId: "bot-alpha")
        #expect(transport.recordedRequests.contains { $0.url?.path == "/local/automations/auto-9/rerun" })
    }

    @Test("D4: ModelSummaryProfile decodes accountLabel, oauthStatus, oauthExpiresAtMs and detects expired OAuth")
    func oauthAccountLabelAndExpiredStatus() throws {
        let nowMs = Date().timeIntervalSince1970 * 1000
        let json = try JSONValue.decode(Data("""
        {
          "ok": true,
          "revision": "rev-oauth",
          "canEditDefaultRoute": true,
          "profiles": [
            {
              "id": "p-ok",
              "name": "Claude OAuth",
              "providerId": "anthropic",
              "providerName": "Anthropic",
              "model": "claude-sonnet-4-6",
              "authType": "oauth",
              "accountLabel": "alice@example.com",
              "oauthStatus": "connected",
              "oauthExpiresAtMs": \(nowMs + 3_600_000)
            },
            {
              "id": "p-expired",
              "name": "Codex OAuth",
              "providerId": "openai",
              "providerName": "OpenAI",
              "model": "gpt-5.4",
              "authType": "oauth",
              "accountLabel": "work-acct",
              "oauthStatus": "expired",
              "oauthExpiresAtMs": \(nowMs - 60_000)
            }
          ]
        }
        """.utf8))
        let summary = ModelSummaryResponse(json: json)
        let okProf = try #require(summary.profile(for: "p-ok"))
        #expect(okProf.oauthDisplayBadge == "OAuth · alice@example.com")
        #expect(okProf.isOAuthExpiredOrError == false)

        let expProf = try #require(summary.profile(for: "p-expired"))
        #expect(expProf.oauthDisplayBadge == "OAuth · work-acct")
        #expect(expProf.isOAuthExpiredOrError == true)
    }
}
