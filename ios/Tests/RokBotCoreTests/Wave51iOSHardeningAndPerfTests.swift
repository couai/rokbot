import Foundation
import os
import Security
import Testing
@testable import RokBotCore
@testable import RokBotLiveActivityKit

private final class Wave51LinkPreviewURLProtocol: URLProtocol, @unchecked Sendable {
    enum Mode: Sendable {
        case streamingChunks(chunks: [Data], contentType: String, expectedLength: Int64?)
    }

    private static let lock = NSLock()
    nonisolated(unsafe) private static var _handlersByHost: [String: Mode] = [:]
    nonisolated(unsafe) private static var _chunksDelivered: Int = 0
    nonisolated(unsafe) private static var _stopLoadingCalled: Bool = false

    static func configure(_ handlers: [String: Mode]) {
        lock.withLock {
            _handlersByHost = handlers
            _chunksDelivered = 0
            _stopLoadingCalled = false
        }
    }

    static var chunksDelivered: Int {
        lock.withLock { _chunksDelivered }
    }

    static var stopLoadingCalled: Bool {
        lock.withLock { _stopLoadingCalled }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        let host = url.host?.lowercased() ?? ""
        let mode = Self.lock.withLock { Self._handlersByHost[host] }
        switch mode {
        case .streamingChunks(let chunks, let contentType, let expectedLength):
            var headers: [String: String] = ["Content-Type": contentType]
            if let expectedLength {
                headers["Content-Length"] = "\(expectedLength)"
            }
            let resp = HTTPURLResponse(
                url: url,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: headers
            )!
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            for chunk in chunks {
                let stopped = Self.lock.withLock { Self._stopLoadingCalled }
                if stopped { return }
                Self.lock.withLock { Self._chunksDelivered += 1 }
                client?.urlProtocol(self, didLoad: chunk)
            }
            client?.urlProtocolDidFinishLoading(self)

        case nil:
            let resp = HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: nil)!
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocolDidFinishLoading(self)
        }
    }

    override func stopLoading() {
        Self.lock.withLock {
            Self._stopLoadingCalled = true
        }
    }
}

@Suite("Wave 51: iOS Hardening & Performance", .serialized)
struct Wave51iOSHardeningAndPerfTests {

    @Test("PersistenceStore recovers from transient open failure and purgeHostData clears knownTailKeys")
    func persistenceStoreTransientRecoveryAndKnownTailKeysPurge() async throws {
        let root = FileManager.default.temporaryDirectory
            .appendingPathComponent("rokbot-w51-db-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }

        // Place a regular file where the parent directory should be so initial open fails transiently.
        let blockingParent = root.appendingPathComponent("blocked-dir")
        FileManager.default.createFile(atPath: blockingParent.path, contents: Data("blocker".utf8))
        let dbURL = blockingParent.appendingPathComponent("cache.sqlite")

        let store = try PersistenceStore(databaseURL: dbURL)
        let entry = TranscriptEntry(id: "e1", kind: "message", timestampMs: 1000, role: "assistant", content: "hello")

        var threwOnBlockedOpen = false
        do {
            try await store.saveTail([entry], hostId: "host-a", agentId: "agent-1")
        } catch {
            threwOnBlockedOpen = true
        }
        #expect(threwOnBlockedOpen == true)
        #expect(await store.isDatabaseOpen() == false)

        // Clear the transient blocker and verify the same PersistenceStore retries and succeeds.
        try FileManager.default.removeItem(at: blockingParent)
        try await store.saveTail([entry], hostId: "host-a", agentId: "agent-1")
        try await store.saveTail([entry], hostId: "host-a", agentId: "agent-2")
        try await store.saveTail([entry], hostId: "host-b", agentId: "agent-1")

        #expect(await store.isDatabaseOpen() == true)
        #expect(await store.hasKnownTailKeyForTesting(hostId: "host-a", agentId: "agent-1") == true)
        #expect(await store.hasKnownTailKeyForTesting(hostId: "host-a", agentId: "agent-2") == true)
        #expect(await store.hasKnownTailKeyForTesting(hostId: "host-b", agentId: "agent-1") == true)

        await store.purgeHostData(hostId: "host-a")
        #expect(await store.hasKnownTailKeyForTesting(hostId: "host-a", agentId: "agent-1") == false)
        #expect(await store.hasKnownTailKeyForTesting(hostId: "host-a", agentId: "agent-2") == false)
        #expect(await store.hasKnownTailKeyForTesting(hostId: "host-b", agentId: "agent-1") == true)
        #expect(await store.loadTail(hostId: "host-a", agentId: "agent-1").isEmpty)
        #expect(await store.loadTail(hostId: "host-b", agentId: "agent-1").map(\.id) == ["e1"])
    }

    @Test("ChatViewModel fetchLinkPreviewDirect parses <=512 KiB HTML prefix on oversized pages and cancels stream")
    func linkPreviewParsesOversizedHTMLPrefix() async {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [Wave51LinkPreviewURLProtocol.self]
        let session = URLSession(
            configuration: cfg,
            delegate: ChatViewModel.LinkPreviewSessionDelegate.shared,
            delegateQueue: nil
        )

        let prefixHTML = Data(#"<html><head><title>Prefix Title</title><meta property="og:description" content="Extracted before 512 KiB cap"></head><body>"#.utf8)
        let chunk64K = Data(repeating: 0x42, count: 64 * 1024)
        let chunks = [prefixHTML] + Array(repeating: chunk64K, count: 14) // > 896 KiB
        let totalLen = Int64(chunks.reduce(0) { $0 + $1.count })

        Wave51LinkPreviewURLProtocol.configure([
            "large-article.example": .streamingChunks(
                chunks: chunks,
                contentType: "text/html; charset=utf-8",
                expectedLength: totalLen
            ),
        ])

        let preview = await ChatViewModel.fetchLinkPreviewDirect(
            rawUrl: "https://large-article.example/long-post",
            session: session
        )
        #expect(preview?.title == "Prefix Title")
        #expect(preview?.description == "Extracted before 512 KiB cap")
        #expect(Wave51LinkPreviewURLProtocol.stopLoadingCalled == true || Wave51LinkPreviewURLProtocol.chunksDelivered < chunks.count)
    }

    @MainActor
    @Test("ChatViewModel deduplicates in-flight link previews, bounds cache, and cleans up attachment temp files and uploadTasks")
    func chatViewModelLinkPreviewDedupAndAttachmentTempCleanup() async throws {
        let linkCallCount = OSAllocatedUnfairLock<Int>(initialState: 0)
        let transport = MockTransport { req in
            let path = req.url?.path ?? ""
            if path == "/local/link-preview" {
                let count = linkCallCount.withLock { c -> Int in c += 1; return c }
                let targetUrl = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)?
                    .queryItems?.first(where: { $0.name == "url" })?.value ?? ""
                let payload = """
                {"preview":{"url":"\(targetUrl)","canonicalUrl":"\(targetUrl)","title":"Title \(count)","description":"Desc","siteName":"Example","hostname":"example.com"}}
                """
                return (200, [:], Data(payload.utf8))
            }
            if path == "/local/attachments/upload" {
                return (200, [:], Data(#"{"committedPath":"/attachments/uploaded.txt"}"#.utf8))
            }
            if path == "/local/agents/bot-w51/send" {
                return (200, [:], Data(#"{"ok":true,"entries":[]}"#.utf8))
            }
            return (200, [:], Data(#"{"ok":true}"#.utf8))
        }

        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://rokbot-unit-test.invalid"),
            token: String(repeating: "t", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        session.setPairedForTesting(true)
        let vm = ChatViewModel(agentId: "bot-w51", session: session)

        // 1) Deduplicate concurrent fetchLinkPreview calls for the same URL
        async let p1 = vm.fetchLinkPreview(url: "https://example.com/dedup")
        async let p2 = vm.fetchLinkPreview(url: "https://example.com/dedup")
        let (r1, r2) = await (p1, p2)
        #expect(r1?.title == "Title 1")
        #expect(r2?.title == "Title 1")
        #expect(linkCallCount.withLock { $0 } == 1)

        // 2) Bound linkPreviewsByUrl to maxCachedLinkPreviews
        for idx in 0..<(ChatViewModel.maxCachedLinkPreviews + 10) {
            _ = await vm.fetchLinkPreview(url: "https://example.com/item-\(idx)")
        }
        #expect(vm.linkPreviewsByUrl.count == ChatViewModel.maxCachedLinkPreviews)
        #expect(vm.linkPreviewCacheOrderCountForTesting == ChatViewModel.maxCachedLinkPreviews)

        // 3) Attachment temp cleanup on removeAttachment, clearDraft, and sendMessage + uploadTasks pruning
        let srcDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("rokbot-w51-src-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: srcDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: srcDir) }

        let srcA = srcDir.appendingPathComponent("a.txt")
        let srcB = srcDir.appendingPathComponent("b.txt")
        let srcC = srcDir.appendingPathComponent("c.txt")
        try Data("alpha".utf8).write(to: srcA)
        try Data("beta".utf8).write(to: srcB)
        try Data("gamma".utf8).write(to: srcC)

        vm.addAttachment(fileURL: srcA, filename: "a.txt", mimeType: "text/plain", copyToTemp: true)
        for _ in 0..<100 {
            if vm.attachments.first?.isUploaded == true && vm.activeUploadTaskCountForTesting == 0 { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(vm.attachments.count == 1)
        #expect(vm.attachments[0].isUploaded == true)
        #expect(vm.activeUploadTaskCountForTesting == 0)
        let tempPathA = vm.attachments[0].localPath
        #expect(FileManager.default.fileExists(atPath: tempPathA) == true)
        vm.removeAttachment(id: vm.attachments[0].id)
        #expect(FileManager.default.fileExists(atPath: tempPathA) == false)

        vm.addAttachment(fileURL: srcB, filename: "b.txt", mimeType: "text/plain", copyToTemp: true)
        for _ in 0..<100 {
            if vm.attachments.first?.isUploaded == true && vm.activeUploadTaskCountForTesting == 0 { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        let tempPathB = vm.attachments[0].localPath
        #expect(FileManager.default.fileExists(atPath: tempPathB) == true)
        await vm.clearDraft()
        #expect(FileManager.default.fileExists(atPath: tempPathB) == false)

        vm.addAttachment(fileURL: srcC, filename: "c.txt", mimeType: "text/plain", copyToTemp: true)
        for _ in 0..<100 {
            if vm.attachments.first?.isUploaded == true && vm.activeUploadTaskCountForTesting == 0 { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        let tempPathC = vm.attachments[0].localPath
        #expect(FileManager.default.fileExists(atPath: tempPathC) == true)
        await vm.sendMessage()
        #expect(FileManager.default.fileExists(atPath: tempPathC) == false)
        #expect(FileManager.default.fileExists(atPath: srcC.path) == true)
    }

    @Test("DoubleSandboxedHTMLBuilder handles abrupt HTML5 comments and preserves rawtext script/style/textarea/title")
    func sandboxedPreviewAbruptCommentsAndRawtext() {
        // Abrupt-closing comments must not swallow subsequent <base> or CSP <meta> tags
        let abruptHTML = """
        <!--><base href="https://evil.example"><!---><meta http-equiv="Content-Security-Policy" content="script-src *"><p>Body</p>
        """
        let sanitizedAbrupt = DoubleSandboxedHTMLBuilder.sanitizeInnerHTML(abruptHTML)
        #expect(!sanitizedAbrupt.contains("<base"))
        #expect(!sanitizedAbrupt.contains("script-src *"))
        #expect(sanitizedAbrupt.contains("<p>Body</p>"))

        // Rawtext/RCDATA elements must preserve their contents without stripping <base>/<meta> literals
        let rawtextHTML = """
        <title><base href="https://keep.title"></title>
        <style>/* <base href="https://keep.style"> */ body { color: #111; }</style>
        <textarea><meta http-equiv="Content-Security-Policy" content="keep-textarea"></textarea>
        <script>var a = '<base href="https://keep.script">'; var h = "<html>";</script>
        <base href="https://strip.me">
        <p>Visible</p>
        """
        let sanitizedRawtext = DoubleSandboxedHTMLBuilder.sanitizeInnerHTML(rawtextHTML)
        #expect(sanitizedRawtext.contains(#"<title><base href="https://keep.title"></title>"#))
        #expect(sanitizedRawtext.contains(#"<style>/* <base href="https://keep.style"> */ body { color: #111; }</style>"#))
        #expect(sanitizedRawtext.contains(#"<textarea><meta http-equiv="Content-Security-Policy" content="keep-textarea"></textarea>"#))
        #expect(sanitizedRawtext.contains(#"<script>var a = '<base href="https://keep.script">'; var h = "<html>";</script>"#))
        #expect(!sanitizedRawtext.contains("https://strip.me"))
        #expect(sanitizedRawtext.contains("<p>Visible</p>"))
    }

    @Test("KeychainStore updates duplicate items atomically without deleting existing credentials on update failure")
    func keychainStoreAtomicUpdateOnDuplicate() throws {
        let suiteName = "rokbot.test.w51.keychain.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let state = OSAllocatedUnfairLock<(items: [String: Data], failUpdate: Bool, deleteCalls: Int)>(
            initialState: ([:], false, 0)
        )
        let ops = KeychainOperations(
            add: { query, _ in
                let dict = query as NSDictionary
                let account = dict[kSecAttrAccount] as? String ?? ""
                let data = dict[kSecValueData] as? Data ?? Data()
                return state.withLock { s in
                    if s.items[account] != nil {
                        return errSecDuplicateItem
                    }
                    s.items[account] = data
                    return errSecSuccess
                }
            },
            update: { query, attrs in
                let dict = query as NSDictionary
                let attrDict = attrs as NSDictionary
                let account = dict[kSecAttrAccount] as? String ?? ""
                let data = attrDict[kSecValueData] as? Data ?? Data()
                return state.withLock { s in
                    if s.failUpdate {
                        return errSecInteractionNotAllowed
                    }
                    guard s.items[account] != nil else { return errSecItemNotFound }
                    s.items[account] = data
                    return errSecSuccess
                }
            },
            copyMatching: { query, result in
                let dict = query as NSDictionary
                let account = dict[kSecAttrAccount] as? String ?? ""
                guard let data = state.withLock({ $0.items[account] }) else {
                    return errSecItemNotFound
                }
                result?.pointee = data as CFData
                return errSecSuccess
            },
            delete: { query in
                let dict = query as NSDictionary
                let account = dict[kSecAttrAccount] as? String ?? ""
                return state.withLock { s in
                    s.deleteCalls += 1
                    return s.items.removeValue(forKey: account) == nil ? errSecItemNotFound : errSecSuccess
                }
            }
        )

        let store = KeychainStore(service: "dev.rokbot.test.w51", ops: ops, fallbackDefaults: defaults)
        try store.saveSecret("initial-token", forAccount: "host-w51")
        #expect(try store.loadSecret(forAccount: "host-w51") == "initial-token")

        // Simulate failed update on duplicate: existing credential must remain intact and delete must never be called.
        state.withLock { $0.failUpdate = true }
        #expect(throws: RokBotError.self) {
            try store.saveSecret("broken-update-token", forAccount: "host-w51")
        }
        #expect(try store.loadSecret(forAccount: "host-w51") == "initial-token")
        #expect(state.withLock { $0.deleteCalls } == 0)

        // When update succeeds, new secret is stored cleanly without calling delete.
        state.withLock { $0.failUpdate = false }
        try store.saveSecret("rotated-token", forAccount: "host-w51")
        #expect(try store.loadSecret(forAccount: "host-w51") == "rotated-token")
        #expect(state.withLock { $0.deleteCalls } == 0)
    }

    @Test("KaraokeTranscriptSegmenter buildPreservedLayout preserves original newlines and CJK spacing")
    func karaokePreservedLayoutPreservesNewlinesAndCJKSpacing() {
        let raw = "你好，世界！\nHello, world! 🚀\n第二行"
        let segments = KaraokeTranscriptSegmenter.segment(raw)
        #expect(segments.count >= 10)

        let layout = KaraokeTranscriptSegmenter.buildPreservedLayout(for: raw, segments: segments)
        #expect(layout.joinedText == raw)

        let attr = AttributedString(layout.joinedText)
        #expect(KaraokeTranscriptSegmenter.spokenPrefixEndIndex(in: attr, layout: layout, spokenCount: 0) == nil)

        // After the 6th token ("你好，世界！"), there should be NO spaces inserted between CJK chars.
        if let endCJK = KaraokeTranscriptSegmenter.spokenPrefixEndIndex(in: attr, layout: layout, spokenCount: 6) {
            let prefix = String(attr[attr.startIndex..<endCJK].characters)
            #expect(prefix == "你好，世界！")
        } else {
            Issue.record("Expected non-nil endCJK index")
        }

        // Full segment count should reach the end of the last token without dropping newlines.
        if let endAll = KaraokeTranscriptSegmenter.spokenPrefixEndIndex(in: attr, layout: layout, spokenCount: segments.count) {
            let prefixAll = String(attr[attr.startIndex..<endAll].characters)
            #expect(prefixAll == raw)
        } else {
            Issue.record("Expected non-nil endAll index")
        }
    }

    @Test("RokBotLiveActivityActionStore persists bounded FIFO queue in App Group defaults")
    func liveActivityActionStoreBoundedFIFO() {
        let suiteName = "rokbot.test.w51.liveactivity.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }
        RokBotLiveActivityActionStore.clear(suiteName: suiteName)

        // Enqueue more than maxPendingActions and verify FIFO eviction of oldest entries.
        let totalEnqueued = RokBotLiveActivityActionStore.maxPendingActions + 4
        for idx in 0..<totalEnqueued {
            RokBotLiveActivityActionStore.enqueue(
                RokBotLiveActivityPendingAction(
                    kind: idx % 2 == 0 ? .toggleMute : .skipActiveStep,
                    agentId: "agent-\(idx)",
                    createdAtMs: Int64(1000 + idx)
                ),
                suiteName: suiteName
            )
        }

        var consumed: [RokBotLiveActivityPendingAction] = []
        while let next = RokBotLiveActivityActionStore.consume(suiteName: suiteName) {
            consumed.append(next)
        }

        #expect(consumed.count == RokBotLiveActivityActionStore.maxPendingActions)
        #expect(consumed.first?.agentId == "agent-4")
        #expect(consumed.last?.agentId == "agent-\(totalEnqueued - 1)")
        #expect(RokBotLiveActivityActionStore.consume(suiteName: suiteName) == nil)
    }

    @Test("RedirectSanitizingSessionDelegate blocks public-to-private redirects across 0.0.0.0, ::, RFC1918, CGNAT, and ULA")
    func redirectDelegateBlocksPublicToPrivateNetworks() {
        let publicResp = HTTPURLResponse(
            url: URL(string: "https://cdn.example.com/resource")!,
            statusCode: 302,
            httpVersion: "HTTP/1.1",
            headerFields: nil
        )!
        let dummySession = URLSession(configuration: .ephemeral)
        let publicTask = dummySession.dataTask(with: URL(string: "https://cdn.example.com/resource")!)

        let blockedTargets = [
            "http://0.0.0.0:8080/internal",
            "http://[::]:8080/internal",
            "http://10.1.2.3/secret",
            "http://172.16.0.1/secret",
            "http://172.31.255.254/secret",
            "http://192.168.0.1/secret",
            "http://100.64.0.1/tailnet",
            "http://100.127.255.1/tailnet",
            "http://[fc00::1]/ula",
            "http://[fd12:3456::1]/ula",
            "http://[::ffff:10.0.0.1]/mapped",
        ]
        for target in blockedTargets {
            let req = URLRequest(url: URL(string: target)!)
            #expect(
                RedirectSanitizingSessionDelegate.sanitizedRedirectRequest(
                    for: publicTask,
                    response: publicResp,
                    newRequest: req
                ) == nil,
                "Expected public->private redirect to \(target) to be blocked"
            )
        }

        // LAN-origin cross-origin redirect to another RFC1918 host strips auth headers instead of blocking LAN usage.
        let lanResp = HTTPURLResponse(
            url: URL(string: "http://192.168.1.10:8000/a")!,
            statusCode: 302,
            httpVersion: "HTTP/1.1",
            headerFields: nil
        )!
        let lanTask = dummySession.dataTask(with: URL(string: "http://192.168.1.10:8000/a")!)
        var lanRedirect = URLRequest(url: URL(string: "http://192.168.1.20:8000/b")!)
        lanRedirect.setValue("Bearer secret", forHTTPHeaderField: "Authorization")
        let sanitizedLAN = RedirectSanitizingSessionDelegate.sanitizedRedirectRequest(
            for: lanTask,
            response: lanResp,
            newRequest: lanRedirect
        )
        #expect(sanitizedLAN != nil)
        #expect(sanitizedLAN?.value(forHTTPHeaderField: "Authorization") == nil)
    }
}
