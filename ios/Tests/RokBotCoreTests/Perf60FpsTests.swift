import Foundation
import Testing
@testable import RokBotCore

@Suite("Phase 4 60fps Performance & Unread Divider Contracts")
struct Perf60FpsTests {

    @MainActor
    private func makeSession(
        handler: @escaping @Sendable (URLRequest) throws -> (Int, [String: String], Data) = { _ in (200, [:], Data(#"{"ok":true}"#.utf8)) }
    ) throws -> (AppSessionViewModel, PersistenceStore) {
        let transport = MockTransport(handler: handler)
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: String(repeating: "p", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        session.setPairedForTesting(true)
        return (session, store)
    }

    @Test("PersistenceStore enables WAL mode for file-backed SQLite database")
    func persistenceStoreEnablesWAL() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("rokbot-wal-test-\(UUID().uuidString)", isDirectory: true)
        let dbURL = tmpDir.appendingPathComponent("test.sqlite")
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let store = try PersistenceStore(databaseURL: dbURL)
        let mode = await store.currentJournalMode()
        #expect(mode == "wal")

        let entry = TranscriptEntry(id: "m1", kind: "message", timestampMs: 1000, role: "assistant", content: "hello")
        try await store.saveTail([entry], hostId: "h1", agentId: "a1")
        let loaded = await store.loadTail(hostId: "h1", agentId: "a1")
        #expect(loaded.count == 1)
        #expect(loaded.first?.id == "m1")
    }

    @Test("ChatViewModel cached derived properties stay accurate across mutations")
    @MainActor
    func chatViewModelDerivedCachesStayInSync() throws {
        let (session, _) = try makeSession()
        let vm = ChatViewModel(agentId: "bot-cache", session: session)

        let e1 = TranscriptEntry(id: "u1", kind: "message", timestampMs: 1000, role: "user", content: "hi", clientNonce: "n1", localSendStatus: .failed)
        let eHidden = TranscriptEntry(id: "sys-1", kind: "turn-started", timestampMs: 1100, role: "system", content: nil)
        let e2 = TranscriptEntry(
            id: "a1",
            kind: "message",
            timestampMs: 2000,
            role: "assistant",
            content: "streaming...",
            isStreaming: true
        )
        var eApproval = TranscriptEntry(
            id: "apr-1",
            kind: "approval",
            timestampMs: 2500,
            role: "assistant",
            content: "approve?"
        )
        eApproval.approval = NormalisedApproval(
            approvalType: "command",
            status: .pending,
            requestId: "req-1",
            toolName: "shell",
            title: "ls",
            subtitle: nil,
            detail: nil,
            reason: nil,
            command: "ls",
            expiresAtMs: nil,
            actions: []
        )

        vm.applyTranscriptListForTesting([e1, eHidden, e2, eApproval])
        // Default streamingRepliesEnabled == false hides streaming assistant bubbles while keeping activity active.
        #expect(vm.streamingRepliesEnabled == false)
        #expect(vm.visibleEntries.map(\.id) == ["u1", "apr-1"])
        #expect(vm.entry(withId: "sys-1")?.id == "sys-1")
        #expect(vm.isStreamingAssistantText == true)
        vm.streamingRepliesEnabled = true
        #expect(vm.visibleEntries.map(\.id) == ["u1", "a1", "apr-1"])
        #expect(vm.isStreamingAssistantText == true)
        #expect(vm.tailUserMessageFailed == true)
        #expect(vm.pendingApprovalsCount == 1)
        #expect(vm.bottomStreamingLength == "approve?".count)

        let e1Ack = TranscriptEntry(id: "u1-srv", kind: "message", timestampMs: 1000, role: "user", content: "hi", clientNonce: "n1")
        let e2Done = TranscriptEntry(id: "a1", kind: "message", timestampMs: 2000, role: "assistant", content: "done", isStreaming: false)
        let eUserOk = TranscriptEntry(id: "u2", kind: "message", timestampMs: 3000, role: "user", content: "ok")
        vm.applyTranscriptListForTesting([e1Ack, e2Done, eUserOk])
        #expect(vm.isStreamingAssistantText == false)
        #expect(vm.tailUserMessageFailed == false)
        #expect(vm.pendingApprovalsCount == 0)
        #expect(vm.entry(withId: "apr-1") == nil)
    }

    @Test("HomeViewModel upsertAgent short-circuits equal agents and provides O(1) lookup")
    @MainActor
    func homeViewModelUpsertAndIndex() throws {
        let (session, _) = try makeSession()
        let home = session.home

        let bot = AgentSummary(id: "b1", name: "Alpha")
        home.upsertAgent(bot)
        #expect(home.agent(for: "b1")?.name == "Alpha")
        #expect(home.agent(for: "missing") == nil)

        // Equal upsert returns early without duplicating
        home.upsertAgent(bot)
        #expect(home.agents.count == 1)

        // Updated upsert replaces indexed entry
        var updated = bot
        updated.name = "Alpha v2"
        home.upsertAgent(updated)
        #expect(home.agents.count == 1)
        #expect(home.agent(for: "b1")?.name == "Alpha v2")
    }

    @Test("SSELineParser handles CRLF, keepalive comments, multi-line data, retry, and EOF flush")
    func sseLineParserFrames() {
        var parser = SSELineParser()
        #expect(parser.feed(line: ": keepalive ping\r") == nil)
        #expect(parser.feed(line: "retry: 2500\r") == nil)
        #expect(parser.feed(line: "id: evt-42\r") == nil)
        #expect(parser.feed(line: "event: transcript\r") == nil)
        #expect(parser.feed(line: "data: line1\r") == nil)
        #expect(parser.feed(line: "data: line2") == nil)

        let frame = parser.feed(line: "\r")
        #expect(frame?.id == "evt-42")
        #expect(frame?.event == "transcript")
        #expect(frame?.data == "line1\nline2")
        #expect(frame?.retryMs == 2500)

        // EOF flush without trailing blank line
        #expect(parser.feed(line: "data: tail") == nil)
        let flushed = parser.flush()
        #expect(flushed?.data == "tail")
        #expect(flushed?.id == "evt-42")
    }

    @Test("Phase 4.4: computeFirstNewDivider skips bot replies before user's latest sent message")
    @MainActor
    func unreadDividerSkipsOlderRepliesBeforeUserMessage() throws {
        let (session, _) = try makeSession()
        let vm = ChatViewModel(agentId: "bot-unread", session: session)

        let e1 = TranscriptEntry(id: "e1", kind: "message", timestampMs: 1000, role: "user", content: "q1")
        let e2 = TranscriptEntry(id: "e2", kind: "message", timestampMs: 2000, role: "assistant", content: "a1")
        let e3 = TranscriptEntry(id: "e3", kind: "message", timestampMs: 3000, role: "user", content: "q2")
        let e4 = TranscriptEntry(id: "e4", kind: "message", timestampMs: 4000, role: "assistant", content: "a2")

        // Stale lastViewedAt=1500 is before e2(2000), but user sent e3(3000) later -> divider must anchor at e4!
        vm.applyTranscriptListForTesting([e1, e2, e3, e4])
        vm.setLastViewedAtOnOpenForTesting(1500)
        vm.computeFirstNewDivider()
        #expect(vm.firstNewEntryId == "e4")

        // If user sent the very last message with no newer bot reply -> divider must be nil!
        vm.applyTranscriptListForTesting([e1, e2, e3])
        vm.setLastViewedAtOnOpenForTesting(1500)
        vm.computeFirstNewDivider()
        #expect(vm.firstNewEntryId == nil)
    }

    @Test("Phase 4.4: sendMessage immediately clears firstNewEntryId and marks agent read locally")
    @MainActor
    func sendMessageClearsStaleUnreadDivider() async throws {
        let (session, _) = try makeSession { req in
            return (200, [:], Data(#"{"ok":true}"#.utf8))
        }
        var agent = AgentSummary(id: "bot-send", name: "Sender", hasUnread: true, unreadCount: 1)
        agent.lastViewedAt = 1000
        session.home.upsertAgent(agent)

        let vm = ChatViewModel(agentId: "bot-send", session: session)
        let e1 = TranscriptEntry(id: "e1", kind: "message", timestampMs: 1500, role: "assistant", content: "unread reply")
        vm.applyTranscriptListForTesting([e1])
        vm.setLastViewedAtOnOpenForTesting(1000)
        vm.computeFirstNewDivider()
        #expect(vm.firstNewEntryId == "e1")

        vm.composerText = "Got it!"
        await vm.sendMessage()

        #expect(vm.firstNewEntryId == nil)
        #expect(session.home.agent(for: "bot-send")?.hasUnread == false)
        #expect(session.home.agent(for: "bot-send")?.unreadCount == 0)
    }
}
