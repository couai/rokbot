import Foundation
import os
import Testing
@testable import RokBotCore

private final class Wave53MockTransport: HTTPTransport, @unchecked Sendable {
    private let requests = OSAllocatedUnfairLock<[URLRequest]>(initialState: [])
    private let handler: @Sendable (URLRequest) async throws -> (Int, [String: String], Data)

    init(_ handler: @escaping @Sendable (URLRequest) async throws -> (Int, [String: String], Data)) {
        self.handler = handler
    }

    var recordedRequests: [URLRequest] {
        requests.withLock { $0 }
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.withLock { $0.append(request) }
        let (status, headers, data) = try await handler(request)
        let resp = HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        )!
        return (data, resp)
    }
}

private final class Wave53URLProtocol: URLProtocol, @unchecked Sendable {
    enum Mode: Sendable {
        case redirect(to: URL)
        case payload(Data, contentType: String)
    }

    private static let lock = NSLock()
    nonisolated(unsafe) private static var _handlersByHost: [String: Mode] = [:]
    nonisolated(unsafe) private static var _recordedRequests: [URLRequest] = []
    private let stateLock = NSLock()
    private var isStopped = false

    static func configure(_ handlers: [String: Mode]) {
        lock.withLock {
            _handlersByHost = handlers
            _recordedRequests.removeAll()
        }
    }

    static var recordedRequests: [URLRequest] {
        lock.withLock { _recordedRequests }
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        guard let url = request.url else {
            client?.urlProtocol(self, didFailWithError: URLError(.badURL))
            return
        }
        let host = url.host?.lowercased() ?? ""
        let mode = Self.lock.withLock { () -> Mode? in
            Self._recordedRequests.append(request)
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
            var nextReq = URLRequest(url: target)
            nextReq.allHTTPHeaderFields = request.allHTTPHeaderFields
            client?.urlProtocol(self, wasRedirectedTo: nextReq, redirectResponse: resp)
            DispatchQueue.global().asyncAfter(deadline: .now() + 0.02) { [weak self] in
                guard let self else { return }
                let stopped = self.stateLock.withLock { self.isStopped }
                if !stopped {
                    self.client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
                    self.client?.urlProtocolDidFinishLoading(self)
                }
            }
        case .payload(let data, let contentType):
            let resp = HTTPURLResponse(
                url: url,
                statusCode: 200,
                httpVersion: "HTTP/1.1",
                headerFields: ["Content-Type": contentType, "Content-Length": "\(data.count)"]
            )!
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: data)
            client?.urlProtocolDidFinishLoading(self)
        case nil:
            let resp = HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: nil)!
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocolDidFinishLoading(self)
        }
    }

    override func stopLoading() {
        stateLock.withLock { isStopped = true }
    }
}

private final class Wave53SlowTailcatRuntime: TailcatNativeRuntime, @unchecked Sendable {
    private let lock = NSLock()
    var isAvailable: Bool = true
    var startResultURL = "http://127.0.0.1:42553"
    var startCalls = 0
    var stopCalls = 0
    private var nextHandle: Int32 = 20

    func generateIdentityJSON() -> String? {
        #"{"private":"w53-priv","public":"w53-pub"}"#
    }

    func startTunnel(configJSON: String) -> (handle: Int32, status: TailcatTunnelStatus?, error: String?) {
        lock.lock()
        defer { lock.unlock() }
        startCalls += 1
        let h = nextHandle
        nextHandle += 1
        return (h, TailcatTunnelStatus(listening: true, state: "ready", path: "direct", localURL: startResultURL), nil)
    }

    func tunnelStatus(handle: Int32) -> TailcatTunnelStatus? {
        TailcatTunnelStatus(listening: true, state: "ready", path: "direct", localURL: startResultURL)
    }

    func stopTunnel(handle: Int32) {
        lock.lock()
        stopCalls += 1
        lock.unlock()
    }
}

@Suite("Wave 53: iOS Hardening & Concurrency Fixes", .serialized)
struct Wave53iOSHardeningAndPerfTests {

    @Test("RedirectSanitizingSessionDelegate strips Cookie/Cookie2 and blocks https->http downgrade redirects")
    func redirectDelegateStripsCookiesAndBlocksHttpsDowngrade() throws {
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }

        func redirect(from: URL, to: URL) -> URLRequest? {
            var orig = URLRequest(url: from)
            orig.setValue("Bearer w53-secret", forHTTPHeaderField: "Authorization")
            orig.setValue("admin-pw", forHTTPHeaderField: "X-RokBot-Admin-Password")
            orig.setValue("sid=abc", forHTTPHeaderField: "Cookie")
            orig.setValue("$Version=1; sid2=xyz", forHTTPHeaderField: "Cookie2")
            orig.setValue("image/png", forHTTPHeaderField: "Accept")
            let task = session.dataTask(with: orig)
            let response = HTTPURLResponse(
                url: from,
                statusCode: 302,
                httpVersion: "HTTP/1.1",
                headerFields: ["Location": to.absoluteString]
            )!
            var next = URLRequest(url: to)
            next.allHTTPHeaderFields = orig.allHTTPHeaderFields
            return RedirectSanitizingSessionDelegate.sanitizedRedirectRequest(
                for: task,
                response: response,
                newRequest: next
            )
        }

        let httpsOrigin = URL(string: "https://paired.rokbot-unit-test.invalid/local/file")!

        // 1. Both cross-host and same-host https -> http downgrades MUST be blocked
        #expect(redirect(from: httpsOrigin, to: URL(string: "http://cdn.rokbot-unit-test.invalid/file")!) == nil)
        #expect(redirect(from: httpsOrigin, to: URL(string: "http://paired.rokbot-unit-test.invalid/file")!) == nil)

        // 2. Cross-origin https -> https strips Authorization, X-RokBot-Admin-Password, Cookie, and Cookie2
        let sanitized = try #require(
            redirect(from: httpsOrigin, to: URL(string: "https://cdn.rokbot-unit-test.invalid/file")!)
        )
        #expect(sanitized.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "authorization" }) == false)
        #expect(sanitized.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "x-rokbot-admin-password" }) == false)
        #expect(sanitized.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "cookie" }) == false)
        #expect(sanitized.allHTTPHeaderFields?.keys.contains(where: { $0.lowercased() == "cookie2" }) == false)
        #expect(sanitized.value(forHTTPHeaderField: "Accept") == "image/png")

        // 3. Same-origin https -> https preserves auth and cookies
        let sameOrigin = try #require(
            redirect(from: httpsOrigin, to: URL(string: "https://paired.rokbot-unit-test.invalid/other")!)
        )
        #expect(sameOrigin.value(forHTTPHeaderField: "Authorization") == "Bearer w53-secret")
        #expect(sameOrigin.value(forHTTPHeaderField: "Cookie") == "sid=abc")
    }

    @Test("ProgressiveImageFetchPolicy uses ephemeral cookie-less session and blocks SSRF/unresolvable URLs")
    func progressiveImageFallbackValidationAndEphemeralConfig() async throws {
        // 1. Verify production fallbackSession is ephemeral and cookie-less
        let cfg = ChatViewModel.ProgressiveImageFetchPolicy.fallbackSession.configuration
        #expect(cfg.httpShouldSetCookies == false)
        #expect(cfg.httpCookieAcceptPolicy == .never)
        #expect(cfg.httpCookieStorage !== HTTPCookieStorage.shared)

        let testCfg = ChatViewModel.ProgressiveImageFetchPolicy.makeFallbackSessionConfiguration()
        testCfg.protocolClasses = [Wave53URLProtocol.self]
        let mockSession = URLSession(
            configuration: testCfg,
            delegate: RedirectSanitizingSessionDelegate.shared,
            delegateQueue: nil
        )

        // 2. SSRF URLs are rejected before any request is issued (even with injected session)
        Wave53URLProtocol.configure([
            "127.0.0.1": .payload(Data([0x89, 0x50, 0x4E, 0x47]), contentType: "image/png"),
            "169.254.169.254": .payload(Data([0x89, 0x50, 0x4E, 0x47]), contentType: "image/png"),
        ])
        for bad in [
            "http://127.0.0.1:18990/secret.png",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/internal.png",
            "file:///etc/passwd",
        ] {
            let res = await ChatViewModel.ProgressiveImageFetchPolicy.fetchFallbackData(
                url: URL(string: bad)!,
                session: mockSession
            )
            #expect(res == nil)
        }
        #expect(Wave53URLProtocol.recordedRequests.isEmpty)

        // 3. With default session (skipDNSCheck == false), unresolvable .invalid host fails DNS check before request
        let unresolvable = await ChatViewModel.ProgressiveImageFetchPolicy.fetchFallbackData(
            url: URL(string: "https://nonexistent.rokbot-unit-test.invalid/img.png")!
        )
        #expect(unresolvable == nil)

        // 4. With injected mock session, redirect to loopback or https->http downgrade is blocked,
        // and cross-origin https->https strips Cookie/Cookie2/Authorization
        Wave53URLProtocol.configure([
            "img-src.rokbot-unit-test.invalid": .redirect(to: URL(string: "http://127.0.0.1/secret.png")!),
            "127.0.0.1": .payload(Data([1, 2, 3]), contentType: "image/png"),
        ])
        let blockedSSRF = await ChatViewModel.ProgressiveImageFetchPolicy.fetchFallbackData(
            url: URL(string: "https://img-src.rokbot-unit-test.invalid/a.png")!,
            session: mockSession
        )
        #expect(blockedSSRF == nil)
        #expect(Wave53URLProtocol.recordedRequests.allSatisfy { $0.url?.host == "img-src.rokbot-unit-test.invalid" })

        Wave53URLProtocol.configure([
            "downgrade.rokbot-unit-test.invalid": .redirect(to: URL(string: "http://cdn.rokbot-unit-test.invalid/a.png")!),
            "cdn.rokbot-unit-test.invalid": .payload(Data([4, 5, 6]), contentType: "image/png"),
        ])
        let blockedDowngrade = await ChatViewModel.ProgressiveImageFetchPolicy.fetchFallbackData(
            url: URL(string: "https://downgrade.rokbot-unit-test.invalid/a.png")!,
            session: mockSession
        )
        #expect(blockedDowngrade == nil)

        Wave53URLProtocol.configure([
            "start.rokbot-unit-test.invalid": .redirect(to: URL(string: "https://cdn.rokbot-unit-test.invalid/a.png")!),
            "cdn.rokbot-unit-test.invalid": .payload(Data([7, 8, 9]), contentType: "image/png"),
        ])
        let okData = await ChatViewModel.ProgressiveImageFetchPolicy.fetchFallbackData(
            url: URL(string: "https://start.rokbot-unit-test.invalid/a.png")!,
            headers: ["Authorization": "Bearer secret", "Cookie": "sid=1", "Cookie2": "s2=2"],
            session: mockSession
        )
        #expect(okData == Data([7, 8, 9]))
        let cdnReq = try #require(Wave53URLProtocol.recordedRequests.last)
        #expect(cdnReq.url?.host == "cdn.rokbot-unit-test.invalid")
        #expect(cdnReq.value(forHTTPHeaderField: "Authorization") == nil)
        #expect(cdnReq.value(forHTTPHeaderField: "Cookie") == nil)
        #expect(cdnReq.value(forHTTPHeaderField: "Cookie2") == nil)
    }

    @Test("SandboxedPreviewPolicy resists <div title=\"<html\"> shell spoofing and leading UTF-8 BOM before <!doctype html>")
    func sandboxedPreviewAttributeSpoofingAndBOM() throws {
        func unescapeSrcDoc(_ outer: String) -> String {
            guard let start = outer.range(of: #"srcdoc=""#)?.upperBound,
                  let end = outer.range(of: #""></iframe>"#)?.lowerBound else {
                return ""
            }
            return String(outer[start..<end])
                .replacingOccurrences(of: "&lt;", with: "<")
                .replacingOccurrences(of: "&gt;", with: ">")
                .replacingOccurrences(of: "&quot;", with: "\"")
                .replacingOccurrences(of: "&amp;", with: "&")
        }

        // 1. <div title="<html"> must NOT be mistaken for a document shell tag
        let fragment = #"<div title="<html">hello</div>"#
        let fragmentOuter = DoubleSandboxedHTMLBuilder.buildOuterDocument(innerHTML: fragment, isDark: false)
        let fragmentInner = unescapeSrcDoc(fragmentOuter)
        #expect(fragmentInner.contains("<!doctype html>"))
        #expect(fragmentInner.contains(#"<body><div title="<html">hello</div></body>"#))

        // 2. Leading UTF-8 BOM (\u{FEFF}) before <!doctype html><html><head> injects CSP inside <head>
        let bomWithHead = "\u{FEFF}<!doctype html><html><head><title>BOM</title></head><body><script>evil();</script></body></html>"
        let bomHeadInner = unescapeSrcDoc(DoubleSandboxedHTMLBuilder.buildOuterDocument(innerHTML: bomWithHead, isDark: false))
        let headRange = try #require(bomHeadInner.range(of: "<head>"))
        let cspRange = try #require(bomHeadInner.range(of: DoubleSandboxedHTMLBuilder.strictCSP))
        #expect(cspRange.lowerBound > headRange.lowerBound)
        #expect(bomHeadInner.hasPrefix("\u{FEFF}<!doctype html>"))

        // 3. Leading UTF-8 BOM (\u{FEFF}) before <!doctype html> without <head> injects <head>...CSP...</head> AFTER <!doctype html>
        let bomNoHead = "\u{FEFF}<!doctype html><body><script>evil();</script></body></html>"
        let bomNoHeadInner = unescapeSrcDoc(DoubleSandboxedHTMLBuilder.buildOuterDocument(innerHTML: bomNoHead, isDark: false))
        let doctypeRange = try #require(bomNoHeadInner.range(of: "<!doctype html>"))
        let injectedHeadRange = try #require(bomNoHeadInner.range(of: "<head><meta http-equiv=\"Content-Security-Policy\""))
        #expect(injectedHeadRange.lowerBound >= doctypeRange.upperBound)
    }

    @MainActor
    @Test("AppSessionViewModel.refreshWidgetDeckInBackground resists concurrent login race and manages transient Tailcat when paired")
    func refreshWidgetDeckConcurrencyAndPairedTailcat() async throws {
        let loginToken = String(repeating: "L", count: 32)
        let staleToken = String(repeating: "S", count: 32)
        let tcLink = "tailcat://connect/tc\(String(repeating: "d", count: 42))?port=8000"

        // 1. Concurrent login() race while refreshWidgetDeckInBackground() is mid-startAndProbe
        let probeEntered = OSAllocatedUnfairLock<Bool>(initialState: false)
        let releaseProbe = OSAllocatedUnfairLock<Bool>(initialState: false)
        let rt1 = Wave53SlowTailcatRuntime()
        rt1.startResultURL = "http://127.0.0.1:42553"

        let transport1 = Wave53MockTransport { req in
            let path = req.url?.path ?? ""
            let host = req.url?.host ?? ""
            if host == "127.0.0.1" && path == "/healthz" {
                probeEntered.withLock { $0 = true }
                while !releaseProbe.withLock({ $0 }) {
                    try await Task.sleep(nanoseconds: 10_000_000)
                }
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
            if path == "/connect/login" || path == "/connect/pair" {
                return (200, [:], Data(#"{"token":"\#(loginToken)","deviceId":"dev-login","gatewayUrl":"http://rokbot-unit-test.invalid"}"#.utf8))
            }
            if path == "/api/bootstrapSnapshot" {
                return (200, [:], Data(#"{"agents":[]}"#.utf8))
            }
            if path == "/local/widget/deck" {
                return (200, [:], Data(#"{"version":1,"context":"general","generatedAtMs":1000,"items":[]}"#.utf8))
            }
            return (200, [:], Data(#"{"ok":true}"#.utf8))
        }

        let client1 = RokBotHTTPClient(transport: transport1)
        let secrets1 = InMemorySecretStore()
        let store1 = try PersistenceStore(databaseURL: nil)
        let session1 = AppSessionViewModel(http: client1, secrets: secrets1, store: store1, tailcatRuntime: rt1)
        await session1.bootstrap()

        // Save an unpaired profile that uses Tailcat so refreshWidgetDeckInBackground enters startAndProbe
        let savedStaleProfile = HostProfile(
            gatewayUrl: tcLink,
            deviceId: "dev-stale",
            user: nil,
            pairedAt: 100,
            tailcatLink: tcLink,
            preferTailcat: true
        )
        try await store1.saveHostProfile(savedStaleProfile)
        try secrets1.saveSecret(staleToken, forAccount: savedStaleProfile.hostId)

        let bgTask = Task { @MainActor in
            await session1.refreshWidgetDeckInBackground()
        }

        for _ in 0..<100 {
            if probeEntered.withLock({ $0 }) { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(probeEntered.withLock({ $0 }) == true)

        // Concurrent login() completes while refreshWidgetDeckInBackground() is mid-flight
        try await session1.login(
            hostURLString: "http://rokbot-unit-test.invalid",
            username: "admin",
            password: "pw",
            preferTailcat: false
        )
        releaseProbe.withLock { $0 = true }

        let bgResult = await bgTask.value
        #expect(bgResult == false)
        #expect(session1.isPaired == true)
        #expect(await client1.currentBaseURL()?.absoluteString == "http://rokbot-unit-test.invalid")
        #expect(await client1.currentToken() == loginToken)
        await session1.signOut()

        // 2. Paired session with preferTailcat == true and tailcat.currentLocalURL() == nil
        // starts Tailcat transiently for background refresh and stops it afterwards when backgrounded
        let rt2 = Wave53SlowTailcatRuntime()
        rt2.startResultURL = "http://127.0.0.1:42554"
        let deckHosts = OSAllocatedUnfairLock<[String]>(initialState: [])
        let transport2 = Wave53MockTransport { req in
            let path = req.url?.path ?? ""
            if path == "/healthz" {
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
            if path == "/connect/login" || path == "/connect/pair" {
                return (200, [:], Data(#"{"token":"\#(loginToken)","deviceId":"dev-login-2","gatewayUrl":"http://rokbot-unit-test.invalid"}"#.utf8))
            }
            if path == "/local/widget/deck" {
                if let h = req.url?.host {
                    deckHosts.withLock { $0.append(h) }
                }
                return (200, [:], Data(#"{"version":1,"context":"general","generatedAtMs":2000,"items":[]}"#.utf8))
            }
            return (200, [:], Data(#"{"ok":true}"#.utf8))
        }
        let client2 = RokBotHTTPClient(
            baseURL: URL(string: "http://rokbot-unit-test.invalid"),
            token: loginToken,
            transport: transport2
        )
        let store2 = try PersistenceStore(databaseURL: nil)
        let secrets2 = InMemorySecretStore()
        let session2 = AppSessionViewModel(http: client2, secrets: secrets2, store: store2, tailcatRuntime: rt2)
        await session2.bootstrap()
        try await session2.login(
            hostURLString: "http://rokbot-unit-test.invalid",
            username: "admin",
            password: "pw",
            preferTailcat: true,
            explicitTailcatLink: tcLink
        )
        // Wait for login's background scheduleTailcatActivation to finish before stopping Tailcat and entering background
        for _ in 0..<300 {
            let tcReady = await session2.tailcat.currentLocalURL() != nil
            if session2.isTailcatActive && tcReady { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(session2.isTailcatActive == true)
        await session2.tailcat.stop()
        session2.handleScenePhase(.background)
        #expect(await session2.tailcat.currentLocalURL() == nil)
        let startsBefore = rt2.startCalls
        let stopsBefore = rt2.stopCalls

        let pairedBgResult = await session2.refreshWidgetDeckInBackground()
        #expect(pairedBgResult == true)
        #expect(rt2.startCalls > startsBefore)
        #expect(rt2.stopCalls > stopsBefore)
        #expect(await session2.tailcat.currentLocalURL() == nil)
        #expect(deckHosts.withLock { $0.contains("127.0.0.1") })
        await session2.signOut()
    }

    @Test("MediaDiskCache pruning scans directories outside self.lock without deadlocking concurrent reads or writes")
    func mediaDiskCachePrunesWithoutDeadlockingConcurrentReads() {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("rokbot-w53-cache-\(UUID().uuidString)", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let cache = MediaDiskCache(
            rootDirectory: dir,
            imageHighWaterBytes: 2048,
            imageLowWaterBytes: 1024,
            pruneIntervalWrites: 100
        )

        let probePayload = Data(repeating: 0x2A, count: 512)
        cache.writeImageData(probePayload, forKey: "probe-key")
        for idx in 0..<6 {
            cache.writeImageData(Data(repeating: UInt8(idx + 1), count: 512), forKey: "old-\(idx)")
        }

        let callbackRan = OSAllocatedUnfairLock<Bool>(initialState: false)
        let concurrentReadMatched = OSAllocatedUnfairLock<Bool>(initialState: false)
        cache.onPruneDirectoryScanForTesting = {
            callbackRan.withLock { $0 = true }
            // Re-entrant read/write on the same thread during directory scan would deadlock if self.lock were held.
            if let read = cache.readImageData(forKey: "probe-key"), read == probePayload {
                concurrentReadMatched.withLock { $0 = true }
            }
            cache.writeImageData(Data(repeating: 0x7E, count: 128), forKey: "during-scan")
        }

        cache.pruneImagesNowForTesting()
        #expect(callbackRan.withLock { $0 } == true)
        #expect(concurrentReadMatched.withLock { $0 } == true)
        #expect(cache.readImageData(forKey: "during-scan") == Data(repeating: 0x7E, count: 128))
    }

    @MainActor
    @Test("ChatViewModel AttachmentResourceCleanupBox deletes temp file even when cleanupAll runs before trackTempURL")
    func attachmentCleanupBoxHandlesMidCopyRace() throws {
        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("rokbot-w53-att-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let box = ChatViewModel.AttachmentResourceCleanupBox()
        let tempFile = dir.appendingPathComponent("raced-temp.txt")
        try Data("race".utf8).write(to: tempFile)

        box.cleanupAll()
        #expect(box.isCleanedUp(id: "att-1") == true)
        box.trackTempURL(tempFile, for: "att-1")
        #expect(FileManager.default.fileExists(atPath: tempFile.path) == false)
    }

    @MainActor
    @Test("AudioHelper.startDictationRecording deactivates audio session on failure")
    func dictationStartFailureDeactivatesAudioSession() async throws {
        try await withExclusiveAudioSessionQueue {
            let events = OSAllocatedUnfairLock<[(String, Bool)]>(initialState: [])
            VoiceCallEngine.onAudioSessionQueueEventForTesting = { name, isMain in
                events.withLock { $0.append((name, isMain)) }
            }

            let helper = AudioHelper()
            // Empty settings or invalid state: test startDictationRecording cleanup if recorder fails,
            // or ensure successful recording + stop cleans up off-main.
            do {
                try await helper.startDictationRecording()
                _ = helper.stopDictationRecording()
            } catch {
                // If simulator/headless audio device rejects AVAudioRecorder, startFailed.deactivate must fire
                for _ in 0..<50 {
                    if events.withLock({ $0.contains(where: { $0.0 == "dictation.startFailed.deactivate" }) }) {
                        break
                    }
                    try await Task.sleep(nanoseconds: 10_000_000)
                }
                #expect(events.withLock { $0.contains(where: { $0.0 == "dictation.startFailed.deactivate" && $0.1 == false }) })
                return
            }
            for _ in 0..<50 {
                if events.withLock({ $0.contains(where: { $0.0 == "dictation.stop.deactivate" }) }) {
                    break
                }
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            #expect(events.withLock { $0.contains(where: { $0.0 == "dictation.stop.deactivate" && $0.1 == false }) })
        }
    }
}
