import Foundation
import os
import Testing
@testable import RokBotCore

private final class Wave50LinkPreviewURLProtocol: URLProtocol, @unchecked Sendable {
    enum Mode: Sendable {
        case redirect(to: URL)
        case html(Data, contentType: String)
        case streamingChunks(chunks: [Data], contentType: String, expectedLength: Int64?)
    }

    private static let lock = NSLock()
    nonisolated(unsafe) private static var _handlersByHost: [String: Mode] = [:]
    nonisolated(unsafe) private static var _recordedURLs: [URL] = []
    nonisolated(unsafe) private static var _chunksDelivered: Int = 0
    nonisolated(unsafe) private static var _stopLoadingCalled: Bool = false

    static func configure(_ handlers: [String: Mode]) {
        lock.withLock {
            _handlersByHost = handlers
            _recordedURLs.removeAll()
            _chunksDelivered = 0
            _stopLoadingCalled = false
        }
    }

    static var recordedURLs: [URL] {
        lock.withLock { _recordedURLs }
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
        let mode: Mode? = Self.lock.withLock {
            Self._recordedURLs.append(url)
            return Self._handlersByHost[host]
        }

        switch mode {
        case .redirect(let target):
            let resp = HTTPURLResponse(
                url: url,
                statusCode: 302,
                httpVersion: "HTTP/1.1",
                headerFields: ["Location": target.absoluteString]
            )!
            client?.urlProtocol(self, wasRedirectedTo: URLRequest(url: target), redirectResponse: resp)
            client?.urlProtocolDidFinishLoading(self)

        case .html(let body, let contentType):
            let resp = HTTPURLResponse(
                url: url,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: [
                    "Content-Type": contentType,
                    "Content-Length": "\(body.count)",
                ]
            )!
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: body)
            client?.urlProtocolDidFinishLoading(self)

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

@Suite("Wave 50: iOS Mobile Hardening & Performance", .serialized)
struct Wave50MobileHardeningAndPerfTests {

    @Test("Link preview URL policy blocks loopback, link-local, RFC1918, CGNAT, IPv6 private, and non-HTTP schemes")
    func linkPreviewURLPolicyBlocksSSRFTargets() {
        // Allowed public URLs
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "https://example.com/article")) == true)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://93.184.216.34/page")) == true)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "https://172.15.255.1/ok")) == true)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "https://172.32.0.1/ok")) == true)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "https://100.63.255.254/ok")) == true)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "https://100.128.0.1/ok")) == true)

        // Blocked schemes
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "file:///etc/passwd")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "ftp://example.com/a")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "javascript:alert(1)")) == false)

        // Blocked loopback & unspecified
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://127.0.0.1:18990/api")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://127.10.20.30/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://localhost:8080/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://sub.localhost/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://[::1]:8080/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://0.0.0.0:18990/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://[::]/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://[::ffff:127.0.0.1]/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://2130706433/")) == false)

        // Blocked link-local & metadata
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://169.254.169.254/latest/meta-data/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://[fe80::1]/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://[::ffff:169.254.169.254]/")) == false)

        // Blocked RFC1918, CGNAT, ULA, local/internal hostnames
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://10.0.0.1/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://172.16.0.1/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://172.31.255.254/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://192.168.1.1/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://100.64.0.1/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://100.127.255.254/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://[fc00::1]/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://[fd12:3456::1]/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://printer.local/")) == false)
        #expect(ChatViewModel.isAllowedLinkPreviewURL(URL(string: "http://metadata/")) == false)
    }

    @Test("LinkPreviewSessionDelegate blocks redirects to private/loopback/metadata/non-HTTP targets and strips auth headers")
    func linkPreviewRedirectDelegateBlocksSSRF() {
        let fromURL = URL(string: "https://public.example.com/post")!
        let baseResp = HTTPURLResponse(url: fromURL, statusCode: 302, httpVersion: "HTTP/1.1", headerFields: nil)!

        let blockedTargets = [
            "http://127.0.0.1:18990/api/agents",
            "http://localhost:3000/secret",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.5/internal",
            "http://172.16.10.2/admin",
            "http://192.168.1.10/router",
            "http://100.64.1.2/tailnet",
            "http://[::1]/",
            "http://[::ffff:127.0.0.1]/",
            "file:///etc/hosts",
        ]
        for target in blockedTargets {
            let req = URLRequest(url: URL(string: target)!)
            #expect(
                ChatViewModel.LinkPreviewSessionDelegate.sanitizedRedirectRequest(for: baseResp, newRequest: req) == nil,
                "Expected redirect to \(target) to be blocked"
            )
        }

        var domainRedirect = URLRequest(url: URL(string: "https://cdn.example.org/article")!)
        domainRedirect.setValue("Bearer secret-token", forHTTPHeaderField: "Authorization")
        domainRedirect.setValue("session=xyz", forHTTPHeaderField: "Cookie")
        let sanitizedDomain = ChatViewModel.LinkPreviewSessionDelegate.sanitizedRedirectRequest(
            for: baseResp,
            newRequest: domainRedirect,
            checkDNS: false
        )
        #expect(sanitizedDomain != nil)
        #expect(sanitizedDomain?.value(forHTTPHeaderField: "Authorization") == nil)
        #expect(sanitizedDomain?.value(forHTTPHeaderField: "Cookie") == nil)

        var publicIPRedirect = URLRequest(url: URL(string: "https://1.1.1.1/article")!)
        publicIPRedirect.setValue("Bearer secret-token", forHTTPHeaderField: "Authorization")
        publicIPRedirect.setValue("session=xyz", forHTTPHeaderField: "Cookie")
        let sanitizedIP = ChatViewModel.LinkPreviewSessionDelegate.sanitizedRedirectRequest(
            for: baseResp,
            newRequest: publicIPRedirect
        )
        #expect(sanitizedIP != nil)
        #expect(sanitizedIP?.value(forHTTPHeaderField: "Authorization") == nil)
        #expect(sanitizedIP?.value(forHTTPHeaderField: "Cookie") == nil)
    }

    @Test("fetchLinkPreviewDirect blocks 302 SSRF redirects, caps >512 KiB streams while parsing HTML prefix, and parses valid <=512 KiB HTML")
    func fetchLinkPreviewDirectSSRFAndSizeCap() async {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [Wave50LinkPreviewURLProtocol.self]
        let session = URLSession(
            configuration: cfg,
            delegate: ChatViewModel.LinkPreviewSessionDelegate.shared,
            delegateQueue: nil
        )

        // 1) Redirect from public host to 127.0.0.1:18990 must be blocked before hitting loopback
        Wave50LinkPreviewURLProtocol.configure([
            "public-redir.example": .redirect(to: URL(string: "http://127.0.0.1:18990/internal")!),
            "127.0.0.1": .html(Data("<html><title>SECRET</title></html>".utf8), contentType: "text/html"),
        ])
        let redirResult = await ChatViewModel.fetchLinkPreviewDirect(
            rawUrl: "https://public-redir.example/start",
            session: session
        )
        #expect(redirResult == nil)
        #expect(Wave50LinkPreviewURLProtocol.recordedURLs.allSatisfy { $0.host == "public-redir.example" })

        // 2) Unknown Content-Length stream exceeding 512 KiB cancels cleanly and parses the <=512 KiB HTML prefix
        let chunk64K = Data(repeating: 0x41, count: 64 * 1024)
        let prefixHTML = Data("<html><head><title>Large Page</title></head><body>".utf8)
        let oversizedChunks = [prefixHTML] + Array(repeating: chunk64K, count: 12) // > 768 KiB without Content-Length
        Wave50LinkPreviewURLProtocol.configure([
            "oversized-stream.example": .streamingChunks(
                chunks: oversizedChunks,
                contentType: "text/html; charset=utf-8",
                expectedLength: nil
            ),
        ])
        let oversizedResult = await ChatViewModel.fetchLinkPreviewDirect(
            rawUrl: "https://oversized-stream.example/huge",
            session: session
        )
        #expect(oversizedResult?.title == "Large Page")
        #expect(Wave50LinkPreviewURLProtocol.stopLoadingCalled == true || Wave50LinkPreviewURLProtocol.chunksDelivered < oversizedChunks.count)

        // 3) Valid HTML within 512 KiB succeeds
        let validHTML = Data(#"<html><head><title>RokBot Preview</title><meta property="og:description" content="Safe summary"></head><body>ok</body></html>"#.utf8)
        Wave50LinkPreviewURLProtocol.configure([
            "valid-preview.example": .html(validHTML, contentType: "text/html; charset=utf-8"),
        ])
        let validResult = await ChatViewModel.fetchLinkPreviewDirect(
            rawUrl: "https://valid-preview.example/post",
            session: session
        )
        #expect(validResult?.title == "RokBot Preview")
        #expect(validResult?.description == "Safe summary")
    }

    @Test("DoubleSandboxedPreviewPolicy allows about:srcdoc#fragment and about:blank#fragment in sandboxed frame while blocking external URLs")
    func sandboxedPreviewAllowsFragments() {
        #expect(
            DoubleSandboxedPreviewPolicy.shouldAllowNavigation(
                url: URL(string: "about:srcdoc#section-2"),
                isMainFrame: false,
                allowInitialLoad: false
            ) == true
        )
        #expect(
            DoubleSandboxedPreviewPolicy.shouldAllowNavigation(
                url: URL(string: "about:blank#top"),
                isMainFrame: false,
                allowInitialLoad: false
            ) == true
        )
        #expect(
            DoubleSandboxedPreviewPolicy.shouldAllowNavigation(
                url: URL(string: "about:srcdoc?evil=1"),
                isMainFrame: false,
                allowInitialLoad: false
            ) == false
        )
        #expect(
            DoubleSandboxedPreviewPolicy.shouldAllowNavigation(
                url: URL(string: "https://attacker.example/#about:srcdoc"),
                isMainFrame: false,
                allowInitialLoad: true
            ) == false
        )
        #expect(
            DoubleSandboxedPreviewPolicy.shouldAllowNavigation(
                url: URL(string: "about:blank"),
                isMainFrame: true,
                allowInitialLoad: false
            ) == false
        )
    }

    @Test("DoubleSandboxedHTMLBuilder honors dark mode palette in outer and inner wrapper")
    func sandboxedHTMLBuilderDarkMode() {
        let darkDoc = DoubleSandboxedHTMLBuilder.buildOuterDocument(
            innerHTML: "<p>Hello</p>",
            isDark: true,
            previewScale: false
        )
        #expect(darkDoc.contains("#141414"))
        #expect(darkDoc.contains("#F5F5F7"))
        #expect(darkDoc.contains("data-theme=\"dark\"") || darkDoc.contains("data-theme=&quot;dark&quot;"))

        let lightDoc = DoubleSandboxedHTMLBuilder.buildOuterDocument(
            innerHTML: "<p>Hello</p>",
            isDark: false,
            previewScale: false
        )
        #expect(lightDoc.contains("#FCFCFC"))
        #expect(!lightDoc.contains("#141414;") || !lightDoc.contains("background:#141414"))
    }

    @Test("KaraokeTranscriptSegmenter joined layout and spokenPrefixEndIndex support O(1) prefix styling across CJK and English")
    func karaokeJoinedLayoutAndPrefixEndIndex() {
        let raw = "你好，世界！Hello, world! 🚀"
        let segments = KaraokeTranscriptSegmenter.segment(raw)
        #expect(segments.count >= 6)

        let layout = KaraokeTranscriptSegmenter.buildJoinedLayout(for: segments)
        let attr = AttributedString(layout.joinedText)

        #expect(KaraokeTranscriptSegmenter.spokenPrefixEndIndex(in: attr, layout: layout, spokenCount: 0) == nil)

        for count in 1...segments.count {
            let endIdx = KaraokeTranscriptSegmenter.spokenPrefixEndIndex(in: attr, layout: layout, spokenCount: count)
            #expect(endIdx != nil)
            if let endIdx {
                let prefix = String(attr[attr.startIndex..<endIdx].characters)
                let expected = segments.prefix(count).map(\.text).joined(separator: " ")
                #expect(prefix == expected)
            }
        }

        // Clamping beyond segment count should safely resolve to full joined text
        let overEnd = KaraokeTranscriptSegmenter.spokenPrefixEndIndex(
            in: attr,
            layout: layout,
            spokenCount: segments.count + 5
        )
        #expect(overEnd == attr.endIndex)
    }

    @Test("PersistenceStore opens SQLite lazily inside the actor off MainActor and enables WAL")
    func persistenceStoreLazyOpenAndWAL() async throws {
        let tmpDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("rokbot-w50-lazy-\(UUID().uuidString)", isDirectory: true)
        let dbURL = tmpDir.appendingPathComponent("lazy.sqlite")
        defer { try? FileManager.default.removeItem(at: tmpDir) }

        let store = try PersistenceStore(databaseURL: dbURL)
        #expect(await store.isDatabaseOpen() == false)
        #expect(FileManager.default.fileExists(atPath: dbURL.path) == false)

        let mode = await store.currentJournalMode()
        #expect(mode == "wal")
        #expect(await store.isDatabaseOpen() == true)
        #expect(FileManager.default.fileExists(atPath: dbURL.path) == true)

        let entry = TranscriptEntry(id: "w50-1", kind: "message", timestampMs: 1234, role: "assistant", content: "lazy")
        try await store.saveTail([entry], hostId: "h-w50", agentId: "a-w50")
        let loaded = await store.loadTail(hostId: "h-w50", agentId: "a-w50")
        #expect(loaded.map(\.id) == ["w50-1"])

        let defaultStore = PersistenceStore.makeDefault()
        #expect(await defaultStore.isDatabaseOpen() == false)
    }

    @MainActor
    @Test("ChatViewModel addAttachment(fileURL:) validates and copies off MainActor while rejecting oversized files")
    func chatViewModelFileURLAsyncCopyAndOversizeReject() async throws {
        let transport = MockTransport { req in
            if req.url?.path == "/local/attachments/upload" {
                return (200, [:], Data(#"{"committedPath":"/attachments/ok.bin"}"#.utf8))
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
        let vm = ChatViewModel(agentId: "bot-w50", session: session)

        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("rokbot-w50-att-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        // Create a sparse >25 MiB non-video file to verify oversized rejection happens asynchronously without blocking
        let bigURL = dir.appendingPathComponent("huge.bin")
        FileManager.default.createFile(atPath: bigURL.path, contents: nil)
        let fh = try FileHandle(forWritingTo: bigURL)
        try fh.truncate(atOffset: UInt64(RokBotHTTPClient.maxStandardUploadBytes + 1024))
        try fh.close()

        vm.addAttachment(fileURL: bigURL, filename: "huge.bin", mimeType: "application/octet-stream", copyToTemp: true)
        // Immediately queued pending item synchronously, then pruned asynchronously once size validation runs off MainActor
        #expect(vm.attachments.count == 1)
        for _ in 0..<60 {
            if vm.attachments.isEmpty { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(vm.attachments.isEmpty)
        #expect(session.toastMessage != nil)
    }
}
