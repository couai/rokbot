import Foundation
import os
import Testing
@testable import RokBotCore

private final class Wave52LinkPreviewURLProtocol: URLProtocol, @unchecked Sendable {
    enum Mode: Sendable {
        case redirect(to: URL)
        case payload(Data, contentType: String, statusCode: Int = 200, expectedLength: Int64? = nil)
        case streamingChunks(chunks: [Data], contentType: String, expectedLength: Int64?)
    }

    private static let lock = NSLock()
    nonisolated(unsafe) private static var _handlersByHost: [String: Mode] = [:]
    nonisolated(unsafe) private static var _recordedURLs: [URL] = []
    nonisolated(unsafe) private static var _stopLoadingCalled: Bool = false

    static func configure(_ handlers: [String: Mode]) {
        lock.withLock {
            _handlersByHost = handlers
            _recordedURLs = []
            _stopLoadingCalled = false
        }
    }

    static var recordedURLs: [URL] {
        lock.withLock { _recordedURLs }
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
        Self.lock.withLock { Self._recordedURLs.append(url) }
        let host = url.host?.lowercased() ?? ""
        let mode = Self.lock.withLock { Self._handlersByHost[host] }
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

        case .payload(let data, let contentType, let statusCode, let expectedLength):
            var headers: [String: String] = ["Content-Type": contentType]
            if let expectedLength {
                headers["Content-Length"] = "\(expectedLength)"
            }
            let resp = HTTPURLResponse(
                url: url,
                statusCode: statusCode,
                httpVersion: "HTTP/1.1",
                headerFields: headers
            )!
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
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

private final class Wave52MockTailcatRuntime: TailcatNativeRuntime, @unchecked Sendable {
    private let lock = NSLock()
    let isAvailable: Bool = true
    var startCalls = 0
    var stopCalls = 0
    var startResultURL = "http://127.0.0.1:42345"

    func generateIdentityJSON() -> String? {
        #"{"private":"mock-priv","public":"mock-pub"}"#
    }

    func startTunnel(configJSON: String) -> (handle: Int32, status: TailcatTunnelStatus?, error: String?) {
        lock.withLock { startCalls += 1 }
        return (1, TailcatTunnelStatus(listening: true, state: "ready", path: "direct", localURL: startResultURL), nil)
    }

    func tunnelStatus(handle: Int32) -> TailcatTunnelStatus? {
        TailcatTunnelStatus(listening: true, state: "ready", path: "direct", localURL: startResultURL)
    }

    func stopTunnel(handle: Int32) {
        lock.withLock { stopCalls += 1 }
    }
}

private final class Wave52AsyncMockTransport: HTTPTransport, @unchecked Sendable {
    private let handler: @Sendable (URLRequest) async throws -> (Int, [String: String], Data)

    init(_ handler: @escaping @Sendable (URLRequest) async throws -> (Int, [String: String], Data)) {
        self.handler = handler
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (status, headers, body) = try await handler(request)
        let resp = HTTPURLResponse(
            url: request.url ?? URL(string: "http://rokbot-unit-test.invalid")!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        )!
        return (body, resp)
    }
}

private func makeSockaddrV4(_ a: UInt8, _ b: UInt8, _ c: UInt8, _ d: UInt8) -> sockaddr_storage {
    var storage = sockaddr_storage()
    var sin = sockaddr_in()
    sin.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    sin.sin_family = sa_family_t(AF_INET)
    let bytes: [UInt8] = [a, b, c, d]
    withUnsafeMutableBytes(of: &sin.sin_addr.s_addr) { raw in
        raw.copyBytes(from: bytes)
    }
    withUnsafeMutableBytes(of: &storage) { dst in
        withUnsafeBytes(of: &sin) { src in
            dst.copyMemory(from: src)
        }
    }
    return storage
}

private func makeSockaddrV6(_ ipv6String: String) -> sockaddr_storage {
    var storage = sockaddr_storage()
    var sin6 = sockaddr_in6()
    sin6.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
    sin6.sin6_family = sa_family_t(AF_INET6)
    _ = ipv6String.withCString { cStr in
        inet_pton(AF_INET6, cStr, &sin6.sin6_addr)
    }
    withUnsafeMutableBytes(of: &storage) { dst in
        withUnsafeBytes(of: &sin6) { src in
            dst.copyMemory(from: src)
        }
    }
    return storage
}

private func unescapeSrcDoc(_ outerHTML: String) -> String {
    outerHTML
        .replacingOccurrences(of: "&lt;", with: "<")
        .replacingOccurrences(of: "&gt;", with: ">")
        .replacingOccurrences(of: "&quot;", with: "\"")
        .replacingOccurrences(of: "&amp;", with: "&")
}

@Suite("Wave 52: iOS Hardening & Performance", .serialized)
struct Wave52iOSHardeningAndPerfTests {

    @Test("SandboxedPreviewPolicy blocks --!> comment spoof, entity-encoded http-equiv CSP, rawtext noscript/xmp/noembed/noframes, and head-placement bypasses")
    func sandboxedPreviewCSPBypassHardening() throws {
        // 1. --!> HTML5 comment close must terminate the comment so subsequent <meta> / <base> are stripped.
        let bangCommentHTML = """
        <!-- comment --!><meta http-equiv="Content-Security-Policy" content="script-src *"><base href="https://evil.example/"><p>ok</p>
        """
        let sanitizedBang = DoubleSandboxedHTMLBuilder.sanitizeInnerHTML(bangCommentHTML)
        #expect(!sanitizedBang.lowercased().contains("script-src *"))
        #expect(!sanitizedBang.lowercased().contains("<base"))
        #expect(sanitizedBang.contains("<p>ok</p>"))

        // 2. HTML entity-encoded http-equiv attributes must still be detected and stripped.
        let entityMetaHTML = """
        <meta http-equiv="&#x43;ontent-Security-Policy" content="script-src 'unsafe-eval'">
        <meta http-equiv="&#67;ontent&#x2d;Security&#45;Policy&#45;Report&#x2d;Only" content="default-src *">
        <meta foo="bar"http-equiv="Content&hyphen;Security&hyphen;Policy" content="default-src *">
        <p>safe</p>
        """
        let sanitizedEntities = DoubleSandboxedHTMLBuilder.sanitizeInnerHTML(entityMetaHTML)
        #expect(!sanitizedEntities.lowercased().contains("unsafe-eval"))
        #expect(!sanitizedEntities.lowercased().contains("default-src *"))
        #expect(sanitizedEntities.contains("<p>safe</p>"))

        // 3. noscript, xmp, noembed, noframes are rawtext elements so inner literals are preserved while trailing <base> is stripped.
        let rawtextHTML = """
        <noscript><head><meta http-equiv="Content-Security-Policy" content="keep-noscript"></head></noscript>
        <xmp><base href="https://keep.xmp"></xmp>
        <noembed><meta http-equiv="Content-Security-Policy" content="keep-noembed"></noembed>
        <noframes><base href="https://keep.noframes"></noframes>
        <base href="https://strip.me">
        """
        let sanitizedRawtext = DoubleSandboxedHTMLBuilder.sanitizeInnerHTML(rawtextHTML)
        #expect(sanitizedRawtext.contains("keep-noscript"))
        #expect(sanitizedRawtext.contains("https://keep.xmp"))
        #expect(sanitizedRawtext.contains("keep-noembed"))
        #expect(sanitizedRawtext.contains("https://keep.noframes"))
        #expect(!sanitizedRawtext.contains("https://strip.me"))

        // 4. <noscript><head>, <template><head>, <div><head>, and text before <head> must NOT trap CSP inside inert/body tags.
        let bypassSamples = [
            "<!doctype html><html><noscript><head></head></noscript><body><script>evil();</script></body></html>",
            "<!doctype html><html><template><head></head></template><body><script>evil();</script></body></html>",
            "<!doctype html><html><div><head></head></div><script>evil();</script></html>",
            "<!doctype html><html>hello<head></head><body><script>evil();</script></body></html>",
        ]
        for sample in bypassSamples {
            let outer = DoubleSandboxedHTMLBuilder.buildOuterDocument(innerHTML: sample, isDark: false)
            let inner = unescapeSrcDoc(outer)
            let injectedHead = "<head><meta http-equiv=\"Content-Security-Policy\" content=\"\(DoubleSandboxedHTMLBuilder.strictCSP)\">"
            let injectedRange = try #require(inner.range(of: injectedHead))
            let closeHeadRange = try #require(inner[injectedRange.upperBound...].range(of: "</head>"))
            let bodyOrEvilStart = inner.range(of: "<noscript>")?.lowerBound
                ?? inner.range(of: "<template>")?.lowerBound
                ?? inner.range(of: "<div>")?.lowerBound
                ?? inner.range(of: "hello")?.lowerBound
            let targetStart = try #require(bodyOrEvilStart)
            #expect(closeHeadRange.upperBound <= targetStart)
        }
    }

    @Test("Link preview image & icon fetch helpers use ephemeral cookie-less session, block SSRF redirects, and enforce 512 KiB / 4 MiB bounds")
    func linkPreviewAssetSSRFAndByteBounds() async {
        // 1. Verify production linkPreviewSession is ephemeral and cookie-less
        let cfg = ChatViewModel.linkPreviewSession.configuration
        #expect(cfg.httpShouldSetCookies == false)
        #expect(cfg.httpCookieAcceptPolicy == .never)

        let testCfg = URLSessionConfiguration.ephemeral
        testCfg.protocolClasses = [Wave52LinkPreviewURLProtocol.self]
        let session = URLSession(
            configuration: testCfg,
            delegate: ChatViewModel.LinkPreviewSessionDelegate.shared,
            delegateQueue: nil
        )

        // 2. Redirect from public image URL to loopback / metadata IP must be blocked
        Wave52LinkPreviewURLProtocol.configure([
            "cdn-redir.example": .redirect(to: URL(string: "http://127.0.0.1:18990/secret.png")!),
            "127.0.0.1": .payload(Data([0x89, 0x50, 0x4E, 0x47]), contentType: "image/png"),
        ])
        let blockedRedir = await ChatViewModel.fetchLinkPreviewImageData(
            url: URL(string: "https://cdn-redir.example/hero.png")!,
            maxBytes: ChatViewModel.linkPreviewImageMaxBytes,
            session: session
        )
        #expect(blockedRedir == nil)
        #expect(Wave52LinkPreviewURLProtocol.recordedURLs.allSatisfy { $0.host == "cdn-redir.example" })

        // 3. Icon > 512 KiB must be rejected; <= 512 KiB succeeds
        let oversizeIconChunks = Array(repeating: Data(repeating: 0xAA, count: 128 * 1024), count: 5) // 640 KiB
        Wave52LinkPreviewURLProtocol.configure([
            "big-icon.example": .streamingChunks(chunks: oversizeIconChunks, contentType: "image/png", expectedLength: nil),
            "ok-icon.example": .payload(Data(repeating: 0x11, count: 1024), contentType: "image/png"),
        ])
        let rejectedBigIcon = await ChatViewModel.fetchLinkPreviewImageData(
            url: URL(string: "https://big-icon.example/favicon.png")!,
            maxBytes: ChatViewModel.linkPreviewIconMaxBytes,
            session: session
        )
        #expect(rejectedBigIcon == nil)

        let okIcon = await ChatViewModel.fetchLinkPreviewImageData(
            url: URL(string: "https://ok-icon.example/favicon.png")!,
            maxBytes: ChatViewModel.linkPreviewIconMaxBytes,
            session: session
        )
        #expect(okIcon?.0.count == 1024)

        // 4. Preview image > 4 MiB must be rejected; <= 4 MiB succeeds; HTML/SVG rejected
        let chunk1M = Data(repeating: 0xBB, count: 1024 * 1024)
        Wave52LinkPreviewURLProtocol.configure([
            "huge-hero.example": .streamingChunks(chunks: Array(repeating: chunk1M, count: 5), contentType: "image/jpeg", expectedLength: nil),
            "svg-hero.example": .payload(Data("<svg></svg>".utf8), contentType: "image/svg+xml"),
            "ok-hero.example": .payload(Data(repeating: 0x22, count: 2 * 1024 * 1024), contentType: "image/jpeg"),
        ])
        let rejectedHugeHero = await ChatViewModel.fetchLinkPreviewImageData(
            url: URL(string: "https://huge-hero.example/hero.jpg")!,
            maxBytes: ChatViewModel.linkPreviewImageMaxBytes,
            session: session
        )
        #expect(rejectedHugeHero == nil)

        let rejectedSVGHero = await ChatViewModel.fetchLinkPreviewImageData(
            url: URL(string: "https://svg-hero.example/hero.svg")!,
            maxBytes: ChatViewModel.linkPreviewImageMaxBytes,
            session: session
        )
        #expect(rejectedSVGHero == nil)

        let okHero = await ChatViewModel.fetchLinkPreviewImageData(
            url: URL(string: "https://ok-hero.example/hero.jpg")!,
            maxBytes: ChatViewModel.linkPreviewImageMaxBytes,
            session: session
        )
        #expect(okHero?.0.count == 2 * 1024 * 1024)

        // 5. Synthetic .invalid host still works via explicit mock URLSession
        Wave52LinkPreviewURLProtocol.configure([
            "rokbot-unit-test.invalid": .payload(Data("<html><title>Mock</title></html>".utf8), contentType: "text/html"),
        ])
        let preview = await ChatViewModel.fetchLinkPreviewDirect(
            rawUrl: "http://rokbot-unit-test.invalid/article",
            session: session
        )
        #expect(preview?.title == "Mock")
    }

    @Test("Resolved DNS IP check blocks 127.0.0.1 A and ::1 / private AAAA targets while allowing public A/AAAA")
    func resolvedDNSBlocksLoopbackAndPrivateRecords() {
        // Real getaddrinfo against localhost resolves to 127.0.0.1 / ::1 and must be blocked.
        #expect(ChatViewModel.resolvesHostToAllowedPublicAddress("localhost") == false)

        // Synthetic A record pointing to 127.0.0.1 (e.g. 127.0.0.1.nip.io)
        #expect(
            ChatViewModel.resolvesHostToAllowedPublicAddress("127.0.0.1.nip.io") { _ in
                [makeSockaddrV4(127, 0, 0, 1)]
            } == false
        )

        // Synthetic AAAA record pointing to ::1 / fe80::1 / fc00::1 / ::ffff:127.0.0.1
        for badV6 in ["::1", "fe80::1", "fc00::1", "::ffff:127.0.0.1"] {
            #expect(
                ChatViewModel.resolvesHostToAllowedPublicAddress("rebind.example") { _ in
                    [makeSockaddrV6(badV6)]
                } == false
            )
        }

        // Mixed public A + loopback AAAA must still be blocked
        #expect(
            ChatViewModel.resolvesHostToAllowedPublicAddress("dualstack.example") { _ in
                [makeSockaddrV4(93, 184, 216, 34), makeSockaddrV6("::1")]
            } == false
        )

        // Public A + public AAAA must be allowed
        #expect(
            ChatViewModel.resolvesHostToAllowedPublicAddress("example.com") { _ in
                [makeSockaddrV4(93, 184, 216, 34), makeSockaddrV6("2606:2800:220:1:248:1893:25c8:1946")]
            } == true
        )
    }

    @MainActor
    @Test("AttachmentResourceCleanupBox.cleanupAll and ChatViewModel deinit delete still-owned temporary attachment files")
    func attachmentCleanupAllAndDeinitMidUpload() async throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("rokbot-w52-att-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        // 1. Direct AttachmentResourceCleanupBox.cleanupAll()
        let box = ChatViewModel.AttachmentResourceCleanupBox()
        let trackedTemp = dir.appendingPathComponent("direct-cleanup.txt")
        try Data("hello".utf8).write(to: trackedTemp)
        box.trackTempURL(trackedTemp, for: "item-1")
        #expect(FileManager.default.fileExists(atPath: trackedTemp.path) == true)
        box.cleanupAll()
        #expect(FileManager.default.fileExists(atPath: trackedTemp.path) == false)

        // 2. ChatViewModel early dismiss (deinit) mid-upload deletes copied temp attachment
        let srcFile = dir.appendingPathComponent("mid-upload.txt")
        try Data("payload".utf8).write(to: srcFile)

        let uploadStarted = OSAllocatedUnfairLock<Bool>(initialState: false)
        let transport = Wave52AsyncMockTransport { req in
            let path = req.url?.path ?? ""
            if path.contains("/attachments/upload") {
                uploadStarted.withLock { $0 = true }
                try await Task.sleep(nanoseconds: 5_000_000_000)
                return (200, [:], Data(#"{"committedPath":"/attachments/ok.txt"}"#.utf8))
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

        @MainActor
        func startMidUploadAndDropVM() async -> String? {
            let vm = ChatViewModel(agentId: "bot-w52", session: session)
            vm.addAttachment(fileURL: srcFile, filename: "mid-upload.txt", mimeType: "text/plain", copyToTemp: true)
            for _ in 0..<100 {
                if let p = vm.attachments.first?.localPath,
                   FileManager.default.fileExists(atPath: p),
                   uploadStarted.withLock({ $0 }) {
                    return p
                }
                try? await Task.sleep(nanoseconds: 10_000_000)
            }
            return nil
        }

        let copiedTempPath = await startMidUploadAndDropVM()
        #expect(copiedTempPath != nil)
        // Wait briefly for deinit cleanup
        let pathToCheck = try #require(copiedTempPath)
        for _ in 0..<50 {
            if !FileManager.default.fileExists(atPath: pathToCheck) { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(FileManager.default.fileExists(atPath: pathToCheck) == false)
        #expect(FileManager.default.fileExists(atPath: srcFile.path) == true)
    }

    @MainActor
    @Test("VoiceCallEngine hangup during createVoiceSession failure keeps state .ended instead of overwriting with .error")
    func voiceCallHangupDuringCreateSessionFailureStaysEnded() async throws {
        let createEntered = OSAllocatedUnfairLock<Bool>(initialState: false)
        let releaseFailure = OSAllocatedUnfairLock<Bool>(initialState: false)

        let transport = Wave52AsyncMockTransport { req in
            let path = req.url?.path ?? ""
            if path.contains("/voice/session") {
                createEntered.withLock { $0 = true }
                while !releaseFailure.withLock({ $0 }) {
                    try await Task.sleep(nanoseconds: 10_000_000)
                }
                return (500, [:], Data(#"{"error":"session boom"}"#.utf8))
            }
            return (200, [:], Data(#"{"ok":true}"#.utf8))
        }

        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://rokbot-unit-test.invalid"),
            token: String(repeating: "t", count: 32),
            transport: transport
        )
        let engine = VoiceCallEngine(http: client)
        engine.skipAudioPipelineForTesting = true

        let startTask = Task { @MainActor in
            await engine.startCall(agentId: "bot-w52")
        }

        for _ in 0..<100 {
            if createEntered.withLock({ $0 }) { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(createEntered.withLock({ $0 }) == true)

        // Hang up while createVoiceSession is still in flight
        _ = engine.stopCall(ending: "hung-up", recordReceipt: false, playChimeSound: false)
        #expect(engine.state == .ended)

        // Now let createVoiceSession fail
        releaseFailure.withLock { $0 = true }
        await startTask.value

        #expect(engine.state == .ended)
        #expect(engine.errorMessage == nil)
    }

    @Test("RokBotHTTPClient.rewrittenRequest strips non-empty oldBasePath unconditionally even when newBase path is /")
    func httpClientRewrittenRequestStripsOldBasePathOnRootNewBase() async {
        let oldBase = URL(string: "https://paired.rokbot-unit-test.invalid:8443/sub/prefix")!
        let newBase = URL(string: "http://127.0.0.1:41234/")!
        let client = RokBotHTTPClient(baseURL: oldBase, token: "tok")

        let req = URLRequest(url: URL(string: "https://paired.rokbot-unit-test.invalid:8443/sub/prefix/local/agents?x=1")!)
        let rewritten = await client.rewrittenRequestForTesting(req, from: oldBase, to: newBase)
        #expect(rewritten?.url?.absoluteString == "http://127.0.0.1:41234/local/agents?x=1")

        let rootReq = URLRequest(url: URL(string: "https://paired.rokbot-unit-test.invalid:8443/sub/prefix")!)
        let rewrittenRoot = await client.rewrittenRequestForTesting(rootReq, from: oldBase, to: newBase)
        #expect(rewrittenRoot?.url?.absoluteString == "http://127.0.0.1:41234/")
    }

    @MainActor
    @Test("AppSessionViewModel refreshWidgetDeckInBackground validates schemes, starts Tailcat when tailcat://, and wraps unfocus in backgroundTaskRunner")
    func appSessionWidgetRefreshTailcatAndBackgroundUnfocus() async throws {
        let unfocusCalled = OSAllocatedUnfairLock<Bool>(initialState: false)
        let bgRunnerCalled = OSAllocatedUnfairLock<Bool>(initialState: false)
        let widgetDeckRequested = OSAllocatedUnfairLock<Bool>(initialState: false)

        let transport = Wave52AsyncMockTransport { req in
            let path = req.url?.path ?? ""
            if path == "/health" {
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
            if path == "/local/widget/deck" {
                widgetDeckRequested.withLock { $0 = true }
                return (200, [:], Data(#"{"version":1,"context":"general","generatedAtMs":1000,"items":[]}"#.utf8))
            }
            if path == "/api/setWindowFocused" {
                unfocusCalled.withLock { $0 = true }
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
            return (200, [:], Data(#"{"ok":true}"#.utf8))
        }

        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://rokbot-unit-test.invalid"),
            token: String(repeating: "t", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let secrets = InMemorySecretStore()
        let runtime = Wave52MockTailcatRuntime()
        let tcLink = "tailcat://connect/tc\(String(repeating: "c", count: 42))?port=8000"

        // 1. Invalid gateway scheme (ftp://) must fail cleanly without calling HTTP
        let badProfile = HostProfile(
            gatewayUrl: "ftp://bad.rokbot-unit-test.invalid",
            deviceId: "dev-bad",
            user: nil,
            pairedAt: 100
        )
        try await store.saveHostProfile(badProfile)
        try secrets.saveSecret(String(repeating: "t", count: 32), forAccount: badProfile.hostId)
        let badSession = AppSessionViewModel(http: client, secrets: secrets, store: store, tailcatRuntime: runtime)
        await badSession.bootstrap()
        let badResult = await badSession.refreshWidgetDeckInBackground()
        #expect(badResult == false)
        #expect(widgetDeckRequested.withLock { $0 } == false)

        // 2. tailcat:// gatewayUrl with tailcatLink starts Tailcat tunnel and succeeds
        let tcClient = RokBotHTTPClient(
            baseURL: URL(string: "http://rokbot-unit-test.invalid"),
            token: String(repeating: "t", count: 32),
            transport: transport
        )
        let tcStore = try PersistenceStore(databaseURL: nil)
        let tcSession = AppSessionViewModel(http: tcClient, secrets: secrets, store: tcStore, tailcatRuntime: runtime)
        await tcSession.bootstrap() // completes while store is empty so isPaired stays false
        let tcProfile = HostProfile(
            gatewayUrl: tcLink,
            deviceId: "dev-tc",
            user: nil,
            pairedAt: 100,
            tailcatLink: tcLink,
            preferTailcat: true
        )
        try await tcStore.saveHostProfile(tcProfile)
        try secrets.saveSecret(String(repeating: "t", count: 32), forAccount: tcProfile.hostId)
        let tcResult = await tcSession.refreshWidgetDeckInBackground()
        #expect(tcResult == true)
        #expect(runtime.startCalls >= 1)
        #expect(runtime.stopCalls >= 1)
        #expect(widgetDeckRequested.withLock { $0 } == true)

        // 3. handleScenePhase(.background) wraps setWindowFocused(false) in backgroundTaskRunner
        tcSession.setPairedForTesting(true)
        tcSession.backgroundTaskRunner = { work in
            bgRunnerCalled.withLock { $0 = true }
            work {}
        }
        tcSession.handleScenePhase(.background)
        for _ in 0..<100 {
            if bgRunnerCalled.withLock({ $0 }) && unfocusCalled.withLock({ $0 }) { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(bgRunnerCalled.withLock { $0 } == true)
        #expect(unfocusCalled.withLock { $0 } == true)
    }
}
