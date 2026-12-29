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

    @Test("ModelSummaryProfile.effortLabel supports none, ultra, and persistent")
    func effortLabelsExtended() {
        #expect(!ModelSummaryProfile.effortLabel("none").isEmpty)
        #expect(!ModelSummaryProfile.effortLabel("ultra").isEmpty)
        #expect(!ModelSummaryProfile.effortLabel("persistent").isEmpty)
    }

    @Test("mergeTranscriptEventIntoCache skips SQLite saveTail while streaming and persists on finalization")
    @MainActor
    func mergeTranscriptCacheSkipsStreamingDiskWrites() async throws {
        let (session, store) = try makeSession()
        let profile = HostProfile(gatewayUrl: "http://127.0.0.1:18990", deviceId: "dev-1", user: nil)
        session.setHostProfileForTesting(profile)
        let hostId = profile.hostId

        let streamEv1 = HostSSEEvent(
            id: "s1",
            event: nil,
            channel: "transcript",
            payload: [
                "type": .string("appended"),
                "agentId": .string("bot-stream"),
                "entry": .object([
                    "id": .string("reply-1"),
                    "kind": .string("send-message"),
                    "streaming": .bool(true),
                    "timestampMs": .number(1000),
                    "seq": .number(1),
                    "message": .object(["type": .string("text"), "content": .string("Hel")]),
                ]),
            ],
            rawData: ""
        )
        session.mergeTranscriptEventIntoCache(streamEv1)
        #expect(session.cachedTranscriptTail(for: "bot-stream")?.last?.content == "Hel")
        try await Task.sleep(nanoseconds: 80_000_000)
        // Must NOT have written streaming partial entry to SQLite yet.
        let diskWhileStreaming = await store.loadTail(hostId: hostId, agentId: "bot-stream")
        #expect(diskWhileStreaming.isEmpty)

        let streamEv2 = HostSSEEvent(
            id: "s2",
            event: nil,
            channel: "transcript",
            payload: [
                "type": .string("updated"),
                "agentId": .string("bot-stream"),
                "entry": .object([
                    "id": .string("reply-1"),
                    "kind": .string("send-message"),
                    "streaming": .bool(true),
                    "timestampMs": .number(1000),
                    "seq": .number(1),
                    "message": .object(["type": .string("text"), "content": .string("Hello world")]),
                ]),
            ],
            rawData: ""
        )
        session.mergeTranscriptEventIntoCache(streamEv2)
        #expect(session.cachedTranscriptTail(for: "bot-stream")?.last?.content == "Hello world")

        let finalEv = HostSSEEvent(
            id: "s3",
            event: nil,
            channel: "transcript",
            payload: [
                "type": .string("updated"),
                "agentId": .string("bot-stream"),
                "entry": .object([
                    "id": .string("reply-1"),
                    "kind": .string("send-message"),
                    "streaming": .bool(false),
                    "timestampMs": .number(1000),
                    "seq": .number(1),
                    "message": .object(["type": .string("text"), "content": .string("Hello world!")]),
                ]),
            ],
            rawData: ""
        )
        session.mergeTranscriptEventIntoCache(finalEv)
        let cachedAfterFinal = session.cachedTranscriptTail(for: "bot-stream")
        #expect(cachedAfterFinal?.last?.content == "Hello world!")
        #expect(cachedAfterFinal?.last?.isStreaming == false)
        var diskAfterFinal: [TranscriptEntry] = []
        for _ in 0..<40 {
            diskAfterFinal = await store.loadTail(hostId: hostId, agentId: "bot-stream")
            if !diskAfterFinal.isEmpty { break }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        #expect(diskAfterFinal.last?.content == "Hello world!")
        #expect(diskAfterFinal.last?.isStreaming == false)
    }

    @Test("SSEStreamClient chunked reader decodes multi-chunk split UTF-8 lines and blank-line event delimiters")
    func sseChunkedReaderHandlesSplitUTF8AndDelimiters() async throws {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [SplitChunkSSEURLProtocol.self]
        let urlSession = URLSession(configuration: cfg)

        let sse = SSEStreamClient(
            baseURL: URL(string: "http://127.0.0.1:18996")!,
            token: "tok",
            path: "/events",
            silenceTimeoutSeconds: 10,
            headerTimeoutSeconds: 5,
            session: urlSession
        )

        final class Collector: @unchecked Sendable {
            private let lock = NSLock()
            private var events: [HostSSEEvent] = []
            func append(_ e: HostSSEEvent) {
                lock.lock()
                events.append(e)
                lock.unlock()
            }
            func all() -> [HostSSEEvent] {
                lock.lock()
                defer { lock.unlock() }
                return events
            }
        }
        let collector = Collector()

        await sse.setHandlers(
            onEvent: { ev in
                collector.append(ev)
            },
            onState: { _ in },
            onUnauthorized: { }
        )

        await sse.start()
        for _ in 0..<50 {
            if collector.all().count >= 2 { break }
            try await Task.sleep(nanoseconds: 50_000_000)
        }
        await sse.stop()

        let received = collector.all()
        #expect(received.count >= 2)
        #expect(received[0].channel == "transcript")
        #expect(received[0].payload["text"]?.text == "你好世界🚀")
        #expect(received[1].channel == "ping")
    }

    @Test("MarkdownBlockParser.fastHash64 and segmentBlocks cache stay accurate across repeated calls")
    func markdownParserFastHashAndSegmentCache() {
        let md = "Hello **world**\n\n| A | B |\n|---|---|\n| 1 | 2 |"
        #expect(MarkdownBlockParser.fastHash64(md) == MarkdownBlockParser.fastHash64(md))
        #expect(MarkdownBlockParser.fastHash64(md) != MarkdownBlockParser.fastHash64(md + "!"))

        let first = MarkdownBlockParser.segmentBlocks(from: md, cacheable: true)
        let second = MarkdownBlockParser.segmentBlocks(from: md, cacheable: true)
        #expect(first == second)
        #expect(first.count == 2)
    }

    @Test("HomeViewModel.visibleBotsAppearanceVersion ignores volatile runtime updates and bumps on appearance changes")
    @MainActor
    func visibleBotsAppearanceVersionOnlyBumpsOnVisualChange() throws {
        let (session, _) = try makeSession()
        let home = session.home

        let bot = AgentSummary(id: "b-vis", name: "Alpha", isRunning: false, hasUnread: false, unreadCount: 0)
        home.upsertAgent(bot)
        let v1 = home.visibleBotsAppearanceVersion

        var volatileUpdate = bot
        volatileUpdate.isRunning = true
        volatileUpdate.hasUnread = true
        volatileUpdate.unreadCount = 3
        volatileUpdate.lastMessagePreview = "new preview"
        home.upsertAgent(volatileUpdate)
        #expect(home.visibleBotsAppearanceVersion == v1)

        var visualUpdate = volatileUpdate
        visualUpdate.name = "Alpha Renamed"
        home.upsertAgent(visualUpdate)
        #expect(home.visibleBotsAppearanceVersion > v1)
    }

    @Test("HomeViewModel.markAgentReadLocally is a no-op when agent is already read")
    @MainActor
    func markAgentReadLocallyNoOpWhenAlreadyRead() async throws {
        let (session, _) = try makeSession()
        let home = session.home
        let alreadyRead = AgentSummary(
            id: "bot-read-noop",
            name: "Already Read",
            hasUnread: false,
            unreadCount: 0,
            lastMessageAt: 1000,
            lastViewedAt: 1000
        )
        await home.applyFreshData(agents: [alreadyRead], settings: HostSettings())
        nonisolated(unsafe) var invalidated = false
        withObservationTracking {
            _ = home.groups
        } onChange: {
            invalidated = true
        }
        home.markAgentReadLocally(id: "bot-read-noop", nowMs: 5000)
        #expect(invalidated == false)
        #expect(home.agent(for: "bot-read-noop")?.lastViewedAt == 1000)

        var unreadBot = alreadyRead
        unreadBot.hasUnread = true
        unreadBot.unreadCount = 2
        unreadBot.lastMessageAt = 6000
        home.upsertAgent(unreadBot)
        home.markAgentReadLocally(id: "bot-read-noop", nowMs: 6000)
        #expect(home.agent(for: "bot-read-noop")?.hasUnread == false)
        #expect(home.agent(for: "bot-read-noop")?.unreadCount == 0)
        #expect((home.agent(for: "bot-read-noop")?.lastViewedAt ?? 0) >= 6000)
    }

    @Test("ChatViewModel.parseLinkPreviewHTML works nonisolated off the main actor")
    func parseLinkPreviewHTMLNonisolated() async {
        let html = """
        <html><head>
        <title>Fallback Title</title>
        <meta property="og:title" content="OG Title &amp; More" />
        <meta property="og:description" content="Sample description" />
        <meta property="og:image" content="https://example.com/hero.png" />
        <meta property="og:site_name" content="Example Site" />
        </head></html>
        """
        let preview = await Task.detached {
            ChatViewModel.parseLinkPreviewHTML(
                html: html,
                rawUrl: "https://example.com/post",
                finalUrl: URL(string: "https://example.com/post")!,
                host: "example.com"
            )
        }.value
        #expect(preview?.title == "OG Title & More")
        #expect(preview?.description == "Sample description")
        #expect(preview?.imageDataUrl == "https://example.com/hero.png")
        #expect(preview?.siteName == "Example Site")
        #expect(preview?.hostname == "example.com")
    }

    @Test("HomeViewModel.replaceRoster short-circuits equal roster and caches pinned/custom sections")
    @MainActor
    func homeViewModelReplaceRosterAndSectionCaches() async throws {
        let (session, _) = try makeSession()
        let home = session.home
        let botA = AgentSummary(id: "bot-a", name: "Alpha", isRunning: false, hasUnread: false, unreadCount: 0)
        let botB = AgentSummary(id: "bot-b", name: "Beta", isRunning: false, hasUnread: false, unreadCount: 0)
        let section = SidebarSection(id: "sec-1", name: "Work", agentIds: ["bot-b"])
        await home.applyFreshData(
            agents: [botA, botB],
            settings: HostSettings(raw: .object([
                "pinnedAgentIds": .array([.string("bot-a")]),
                "sidebarSections": .array([
                    .object([
                        "id": .string(section.id),
                        "name": .string(section.name),
                        "agentIds": .array([.string("bot-b")]),
                    ]),
                ]),
            ]))
        )
        #expect(home.pinnedAgents.map(\.id) == ["bot-a"])
        #expect(home.customSidebarSections.map(\.id) == ["sec-1"])
        let rev0 = home.liveActivitySyncRevision

        nonisolated(unsafe) var groupsChanged = false
        withObservationTracking {
            _ = home.groups
        } onChange: {
            groupsChanged = true
        }
        home.replaceRoster([botA, botB])
        #expect(groupsChanged == false)
        #expect(home.liveActivitySyncRevision == rev0)

        var previewOnly = botA
        previewOnly.lastMessagePreview = "quiet update"
        home.replaceRoster([previewOnly, botB])
        #expect(home.liveActivitySyncRevision == rev0)

        var runningNow = previewOnly
        runningNow.isRunning = true
        home.replaceRoster([runningNow, botB])
        #expect(home.liveActivitySyncRevision != rev0)
    }

    @Test("TaskDescriptionFormatter cached regexes and PreviewRichParser cache stay consistent")
    func formatterRegexAndPreviewRichCache() {
        #expect(TaskDescriptionFormatter.isGenericOrNoisyTaskLabel("42/42") == true)
        #expect(TaskDescriptionFormatter.isGenericOrNoisyTaskLabel("目标轮次 3/10") == true)
        #expect(TaskDescriptionFormatter.isGenericOrNoisyTaskLabel("整理发布说明") == false)
        #expect(TaskDescriptionFormatter.isGenericOrNoisyTaskLabel("42/42") == true)

        let raw = "[图片] 看看这个 **重要** 链接"
        let p1 = PreviewRichParser.parse(raw)
        let p2 = PreviewRichParser.parse(raw)
        #expect(p1 == p2)
        #expect(p1.mediaKind != nil)
    }
}

private final class SplitChunkSSEURLProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url,
              let resp = HTTPURLResponse(
                url: url,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": "text/event-stream"]
              ) else { return }
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)

        let fullPayload = Data(
            "id: 1\r\ndata: {\"channel\":\"transcript\",\"payload\":{\"text\":\"你好世界🚀\"}}\r\n\r\n"
                .appending(":heartbeat\n\nid: 2\ndata: {\"channel\":\"ping\",\"payload\":{}}\n\n")
                .utf8
        )
        // Split right through multi-byte UTF-8 and CRLF delimiters.
        let chunkSize = 7
        var offset = 0
        while offset < fullPayload.count {
            let end = min(offset + chunkSize, fullPayload.count)
            client?.urlProtocol(self, didLoad: fullPayload.subdata(in: offset..<end))
            offset = end
        }
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}
