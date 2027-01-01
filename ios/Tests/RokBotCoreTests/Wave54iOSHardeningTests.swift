import AVFoundation
import Foundation
import os
import Testing
@testable import RokBotCore

private final class Wave54URLProtocol: URLProtocol, @unchecked Sendable {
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

private final class Wave54RecordingTransport: HTTPTransport, @unchecked Sendable {
    private let requests = OSAllocatedUnfairLock<[URLRequest]>(initialState: [])

    var recordedRequests: [URLRequest] {
        requests.withLock { $0 }
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.withLock { $0.append(request) }
        let resp = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [:])!
        return (Data("{}".utf8), resp)
    }

    func download(for request: URLRequest, to destinationURL: URL) async throws -> HTTPURLResponse {
        requests.withLock { $0.append(request) }
        return HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: [:])!
    }
}

@Suite("Wave 54: iOS SSRF, Downgrade, OpenURL, AudioSession, LiveActivity & Tmp Pruning", .serialized)
struct Wave54iOSHardeningTests {

    @Test("P0-1: External http(s) attachment URLs reject SSRF/unresolvable targets and use LinkPreviewSessionDelegate without auth or cookies")
    func externalAttachmentSSRFAndEphemeralSession() async throws {
        // 1. Default URLSessionTransport client validates public IP + DNS before returning stream spec or downloading
        let realClient = RokBotHTTPClient(
            baseURL: URL(string: "https://paired.rokbot-unit-test.invalid"),
            token: "secret-paired-token"
        )

        let disallowedTargets = [
            "http://127.0.0.1:8080/secret.png",
            "http://localhost:18990/secret.png",
            "http://[::1]/secret.png",
            "http://169.254.169.254/latest/meta-data/",
            "http://10.0.0.1/intranet.pdf",
            "http://192.168.1.50/lan.pdf",
            "http://intranet/file.pdf",
            "file:///etc/passwd",
            "ftp://1.1.1.1/file.bin",
        ]

        for bad in disallowedTargets {
            let att = AttachmentRef(kind: "image", path: bad, name: "bad.png", mimeType: "image/png")
            let spec = await realClient.resolveAttachmentStreamRequest(att: att, agentId: "bot-1")
            #expect(spec == nil, "Expected nil stream spec for \(bad)")

            let dest = FileManager.default.temporaryDirectory
                .appendingPathComponent("w54-ssrf-\(UUID().uuidString).bin")
            defer { try? FileManager.default.removeItem(at: dest) }
            await #expect(throws: RokBotError.self) {
                _ = try await realClient.downloadURLToTempFile(url: URL(string: bad)!, destinationURL: dest)
            }
            await #expect(throws: RokBotError.self) {
                _ = try await realClient.downloadAttachmentToTempFile(
                    agentId: "bot-1",
                    path: bad,
                    filenameHint: "bad.bin"
                )
            }
        }

        // 2. Paired Host URLs (including Tailcat loopback / direct LAN) still pass and preserve Authorization
        let pairedDirect = AttachmentRef(
            kind: "image",
            path: "https://paired.rokbot-unit-test.invalid/local/attachments/stream?path=ok.png",
            name: "ok.png",
            mimeType: "image/png"
        )
        let pairedSpec = await realClient.resolveAttachmentStreamRequest(att: pairedDirect, agentId: "bot-1")
        #expect(pairedSpec?.headers["Authorization"] == "Bearer secret-paired-token")

        // 3. Disallowed external HTTP(S) URLs in downloadAttachmentToTempFile NEVER fall through to paired readAttachmentChunk RPC
        let mockTransport = Wave54RecordingTransport()
        let mockClient = RokBotHTTPClient(
            baseURL: URL(string: "https://paired.rokbot-unit-test.invalid"),
            token: "secret-paired-token",
            transport: mockTransport
        )
        await #expect(throws: RokBotError.self) {
            _ = try await mockClient.downloadAttachmentToTempFile(
                agentId: "bot-1",
                path: "http://169.254.169.254/latest/meta-data/",
                filenameHint: "meta.txt"
            )
        }
        #expect(mockTransport.recordedRequests.isEmpty)

        // 4. Allowed external URL downloads via LinkPreviewSessionDelegate (strips Authorization/Cookie/Cookie2 & blocks SSRF redirects)
        let extCfg = ChatViewModel.ProgressiveImageFetchPolicy.makeFallbackSessionConfiguration()
        extCfg.protocolClasses = [Wave54URLProtocol.self]
        let extSession = URLSession(
            configuration: extCfg,
            delegate: ChatViewModel.LinkPreviewSessionDelegate.shared,
            delegateQueue: nil
        )
        defer { extSession.invalidateAndCancel() }
        await realClient.setExternalAttachmentSessionForTesting(extSession)

        Wave54URLProtocol.configure([
            "1.1.1.1": .payload(Data("public-ext-bytes".utf8), contentType: "application/octet-stream"),
        ])
        let okDest = FileManager.default.temporaryDirectory
            .appendingPathComponent("w54-ext-ok-\(UUID().uuidString).bin")
        defer { try? FileManager.default.removeItem(at: okDest) }
        let okRes = try await realClient.downloadURLToTempFile(
            url: URL(string: "https://1.1.1.1/public.bin")!,
            headers: [
                "Authorization": "Bearer secret-paired-token",
                "Cookie": "sid=leak",
                "Cookie2": "sid2=leak",
                "Accept": "application/octet-stream",
            ],
            destinationURL: okDest
        )
        #expect(okRes.statusCode == 200)
        #expect(try Data(contentsOf: okDest) == Data("public-ext-bytes".utf8))
        let sentReq = try #require(Wave54URLProtocol.recordedRequests.last)
        #expect(sentReq.value(forHTTPHeaderField: "Authorization") == nil)
        #expect(sentReq.value(forHTTPHeaderField: "Cookie") == nil)
        #expect(sentReq.value(forHTTPHeaderField: "Cookie2") == nil)
        #expect(sentReq.value(forHTTPHeaderField: "Accept") == "application/octet-stream")

        // Redirect from public external IP to loopback must be blocked by LinkPreviewSessionDelegate
        Wave54URLProtocol.configure([
            "1.1.1.1": .redirect(to: URL(string: "http://127.0.0.1:18990/steal")!),
            "127.0.0.1": .payload(Data("secret".utf8), contentType: "text/plain"),
        ])
        let redirDest = FileManager.default.temporaryDirectory
            .appendingPathComponent("w54-ext-redir-\(UUID().uuidString).bin")
        defer { try? FileManager.default.removeItem(at: redirDest) }
        let redirRes = try await realClient.downloadURLToTempFile(
            url: URL(string: "https://1.1.1.1/redir.bin")!,
            destinationURL: redirDest
        )
        #expect(redirRes.statusCode == 302)
        #expect(Wave54URLProtocol.recordedRequests.allSatisfy { $0.url?.host == "1.1.1.1" })
    }

    @Test("P0-2: Blocks same-host https->http downgrades and uses LinkPreviewSessionDelegate + stripped initial headers in fallbackSession")
    func fallbackSessionAndSameHostDowngradeBlocking() async throws {
        // 1. RedirectSanitizingSessionDelegate blocks ALL https -> http downgrades (including same-host)
        let session = URLSession(configuration: .ephemeral)
        defer { session.invalidateAndCancel() }
        let httpsOrigin = URL(string: "https://paired.rokbot-unit-test.invalid/local/file")!
        let sameHostHTTP = URL(string: "http://paired.rokbot-unit-test.invalid/local/file")!
        var orig = URLRequest(url: httpsOrigin)
        orig.setValue("Bearer tok", forHTTPHeaderField: "Authorization")
        let task = session.dataTask(with: orig)
        let resp = HTTPURLResponse(
            url: httpsOrigin,
            statusCode: 302,
            httpVersion: "HTTP/1.1",
            headerFields: ["Location": sameHostHTTP.absoluteString]
        )!
        var next = URLRequest(url: sameHostHTTP)
        next.allHTTPHeaderFields = orig.allHTTPHeaderFields
        #expect(
            RedirectSanitizingSessionDelegate.sanitizedRedirectRequest(
                for: task,
                response: resp,
                newRequest: next
            ) == nil
        )

        // 2. ProgressiveImageFetchPolicy.fallbackSession uses LinkPreviewSessionDelegate.shared
        #expect(
            ChatViewModel.ProgressiveImageFetchPolicy.fallbackSession.delegate
                === ChatViewModel.LinkPreviewSessionDelegate.shared
        )

        // 3. fetchFallbackData strips Authorization / Cookie / Cookie2 on initial request before sending
        let cfg = ChatViewModel.ProgressiveImageFetchPolicy.makeFallbackSessionConfiguration()
        cfg.protocolClasses = [Wave54URLProtocol.self]
        let mockSession = URLSession(
            configuration: cfg,
            delegate: ChatViewModel.LinkPreviewSessionDelegate.shared,
            delegateQueue: nil
        )
        defer { mockSession.invalidateAndCancel() }

        Wave54URLProtocol.configure([
            "img.rokbot-unit-test.invalid": .payload(Data([1, 2, 3, 4]), contentType: "image/png"),
        ])
        let data = await ChatViewModel.ProgressiveImageFetchPolicy.fetchFallbackData(
            url: URL(string: "https://img.rokbot-unit-test.invalid/pic.png")!,
            headers: [
                "authorization": "Bearer secret",
                "X-RokBot-Admin-Password": "pw",
                "cookie": "sid=1",
                "Cookie2": "sid2=2",
                "Accept": "image/png",
            ],
            session: mockSession
        )
        #expect(data == Data([1, 2, 3, 4]))
        let firstReq = try #require(Wave54URLProtocol.recordedRequests.first)
        #expect(firstReq.value(forHTTPHeaderField: "Authorization") == nil)
        #expect(firstReq.value(forHTTPHeaderField: "X-RokBot-Admin-Password") == nil)
        #expect(firstReq.value(forHTTPHeaderField: "Cookie") == nil)
        #expect(firstReq.value(forHTTPHeaderField: "Cookie2") == nil)
        #expect(firstReq.value(forHTTPHeaderField: "Accept") == "image/png")

        // 4. LinkPreviewSessionDelegate blocks redirect to restricted/SSRF target when checkDNS == true,
        // and resolvesHostToAllowedPublicAddress rejects empty DNS & rebinding to private/loopback/metadata IPs.
        let unresolvableRedirect = HTTPURLResponse(
            url: URL(string: "https://1.1.1.1/a.png")!,
            statusCode: 302,
            httpVersion: "HTTP/1.1",
            headerFields: nil
        )!
        let rebindReq = URLRequest(url: URL(string: "https://169.254.169.254/latest/meta-data/")!)
        #expect(
            ChatViewModel.LinkPreviewSessionDelegate.sanitizedRedirectRequest(
                for: unresolvableRedirect,
                newRequest: rebindReq,
                checkDNS: true
            ) == nil
        )

        func makeIPv4Storage(_ a: UInt8, _ b: UInt8, _ c: UInt8, _ d: UInt8) -> sockaddr_storage {
            var storage = sockaddr_storage()
            var sin = sockaddr_in()
            sin.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            sin.sin_family = sa_family_t(AF_INET)
            let bytes: [UInt8] = [a, b, c, d]
            withUnsafeMutableBytes(of: &sin.sin_addr.s_addr) { dst in
                for i in 0..<4 { dst[i] = bytes[i] }
            }
            withUnsafeMutableBytes(of: &storage) { dst in
                withUnsafeBytes(of: sin) { src in
                    dst.copyMemory(from: src)
                }
            }
            return storage
        }

        #expect(ChatViewModel.resolvesHostToAllowedPublicAddress("rebind.example", resolver: { _ in [] }) == false)
        #expect(ChatViewModel.resolvesHostToAllowedPublicAddress("rebind.example", resolver: { _ in [makeIPv4Storage(127, 0, 0, 1)] }) == false)
        #expect(ChatViewModel.resolvesHostToAllowedPublicAddress("rebind.example", resolver: { _ in [makeIPv4Storage(169, 254, 169, 254)] }) == false)
        #expect(ChatViewModel.resolvesHostToAllowedPublicAddress("rebind.example", resolver: { _ in [makeIPv4Storage(10, 0, 0, 1)] }) == false)
        #expect(ChatViewModel.resolvesHostToAllowedPublicAddress("public.example", resolver: { _ in [makeIPv4Storage(1, 1, 1, 1)] }) == true)
    }

    @Test("P1-1: isAllowedExternalOpenURL enforces http/https/mailto scheme allowlist")
    func externalOpenURLSchemeAllowlist() {
        #expect(ChatViewModel.isAllowedExternalOpenURL(URL(string: "https://example.com/path?q=1")) == true)
        #expect(ChatViewModel.isAllowedExternalOpenURL(URL(string: "HTTP://Example.COM")) == true)
        #expect(ChatViewModel.isAllowedExternalOpenURL(URL(string: "mailto:support@example.com")) == true)

        #expect(ChatViewModel.isAllowedExternalOpenURL(URL(string: "javascript:alert(1)")) == false)
        #expect(ChatViewModel.isAllowedExternalOpenURL(URL(string: "file:///etc/passwd")) == false)
        #expect(ChatViewModel.isAllowedExternalOpenURL(URL(string: "tel:+15551234567")) == false)
        #expect(ChatViewModel.isAllowedExternalOpenURL(URL(string: "rokbot://connect?url=https://a.com")) == false)
        #expect(ChatViewModel.isAllowedExternalOpenURL(URL(string: "rokbot-local://plugins/demo")) == false)
        #expect(ChatViewModel.isAllowedExternalOpenURL(URL(string: "data:text/html,<script>alert(1)</script>")) == false)
        #expect(ChatViewModel.isAllowedExternalOpenURL(URL(string: "https:///no-host")) == false)
        #expect(ChatViewModel.isAllowedExternalOpenURL(URL(string: "mailto:")) == false)
        #expect(ChatViewModel.isAllowedExternalOpenURL(nil) == false)
    }

    @MainActor
    @Test("P1-2: AudioHelper serializes and waits on audioSessionQueue before playback and dictation start")
    func audioHelperWaitsForAudioSessionQueueOrdering() async throws {
        try await withExclusiveAudioSessionQueue {
            let events = OSAllocatedUnfairLock<[(String, Bool)]>(initialState: [])
            VoiceCallEngine.onAudioSessionQueueEventForTesting = { name, isMain in
                events.withLock { $0.append((name, isMain)) }
            }

            let helper = AudioHelper()
            let wav = VoiceCallToneSynthesizer.synthesizeWAV(kind: .connect)

            // Enqueue a delayed sentinel on audioSessionQueue, then call sync playAudioData.
            // playAudioData MUST wait until both sentinel and playback.activate finish off-main before returning.
            VoiceCallEngine.audioSessionQueue.async {
                Thread.sleep(forTimeInterval: 0.03)
                events.withLock { $0.append(("sentinel.done", Thread.isMainThread)) }
            }
            try helper.playAudioData(wav, label: "Sync Ordered")
            let afterSyncPlay = events.withLock { $0 }
            #expect(afterSyncPlay.map(\.0) == ["sentinel.done", "playback.activate"])
            #expect(afterSyncPlay.allSatisfy { !$0.1 })
            helper.stopPlayback()

            // Wait for stop deactivation to settle, then verify playStreamURL ordering as well.
            for _ in 0..<50 {
                if events.withLock({ $0.contains(where: { $0.0 == "playback.stop.deactivate" }) }) { break }
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            events.withLock { $0.removeAll() }

            VoiceCallEngine.audioSessionQueue.async {
                Thread.sleep(forTimeInterval: 0.03)
                events.withLock { $0.append(("sentinel.stream.done", Thread.isMainThread)) }
            }
            helper.playStreamURL(URL(string: "https://example.com/audio.mp3")!, label: "Stream Ordered")
            let afterSyncStream = events.withLock { $0 }
            #expect(afterSyncStream.map(\.0) == ["sentinel.stream.done", "playback.activate"])
            #expect(afterSyncStream.allSatisfy { !$0.1 })
            helper.stopPlayback()

            for _ in 0..<50 {
                if events.withLock({ $0.contains(where: { $0.0 == "playback.stop.deactivate" }) }) { break }
                try await Task.sleep(nanoseconds: 10_000_000)
            }
            events.withLock { $0.removeAll() }

            // Async playAudioDataAsync cancels cleanly if stopPlayback runs while waiting on audioSessionQueue.
            VoiceCallEngine.audioSessionQueue.async {
                Thread.sleep(forTimeInterval: 0.04)
                events.withLock { $0.append(("sentinel.async.done", Thread.isMainThread)) }
            }
            var asyncFinishedCount = 0
            let asyncPlayTask = Task { @MainActor in
                try await helper.playAudioDataAsync(wav, label: "Async Cancelled") {
                    asyncFinishedCount += 1
                }
            }
            try await Task.sleep(nanoseconds: 10_000_000)
            helper.stopPlayback()
            try await asyncPlayTask.value
            #expect(helper.isPlayingTTS == false)
            #expect(asyncFinishedCount == 1)

            // Async startDictationRecording runs dictation.activate off-main before AVAudioRecorder.record().
            events.withLock { $0.removeAll() }
            do {
                try await helper.startDictationRecording()
                #expect(events.withLock { $0.contains(where: { $0.0 == "dictation.activate" && $0.1 == false }) })
                _ = helper.stopDictationRecording()
            } catch {
                #expect(events.withLock { $0.contains(where: { $0.0 == "dictation.activate" && $0.1 == false }) })
            }
        }
    }

    @MainActor
    @Test("P1-3: LiveActivityOperationCoordinator serializes per activityId and prevents superseded upsert resurrection")
    func liveActivityCoordinatorSerializesAndBlocksSupersededUpsert() async throws {
        let coordinator = LiveActivityOperationCoordinator()
        var log: [String] = []
        var activeIds: Set<String> = []

        // 1. Enqueue upsert-1, let it enter its async suspension, then enqueue upsert-2 and end-3.
        var upsert1Started = false
        coordinator.enqueue(activityId: "run:bot-1") { gen in
            upsert1Started = true
            log.append("start-upsert-1")
            try? await Task.sleep(nanoseconds: 30_000_000)
            if coordinator.isCurrent(generation: gen, for: "run:bot-1") {
                activeIds.insert("run:bot-1")
                log.append("commit-upsert-1")
            } else {
                log.append("superseded-upsert-1")
            }
        }

        while !upsert1Started {
            await Task.yield()
        }

        coordinator.enqueue(activityId: "run:bot-1") { gen in
            // Skipped automatically because end-3 already bumped generation while upsert-2 was queued
            if coordinator.isCurrent(generation: gen, for: "run:bot-1") {
                activeIds.insert("run:bot-1")
                log.append("commit-upsert-2")
            }
        }

        let endTask = coordinator.enqueue(activityId: "run:bot-1") { gen in
            #expect(coordinator.isCurrent(generation: gen, for: "run:bot-1"))
            activeIds.remove("run:bot-1")
            log.append("commit-end-3")
        }

        await endTask.value
        #expect(activeIds.isEmpty)
        #expect(log == ["start-upsert-1", "superseded-upsert-1", "commit-end-3"])

        // 2. bumpAllGenerations invalidates pending operations across IDs during endAllActivities
        var leaked = false
        let pending = coordinator.enqueue(activityId: "approval:bot-2") { _ in
            leaked = true
        }
        coordinator.bumpAllGenerations(extraIds: ["approval:bot-2"])
        await coordinator.drainAll()
        _ = await pending.value
        #expect(leaked == false)
    }

    @Test("P2-1: TemporaryAttachmentCachePruner enforces TTL and size bounds across managed prefixes only")
    func temporaryAttachmentCachePruning() throws {
        let fm = FileManager.default
        let dir = fm.temporaryDirectory.appendingPathComponent("rokbot-w54-tmp-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: dir) }

        let now = Date(timeIntervalSince1970: 2_000_000_000)
        let expiredDate = now.addingTimeInterval(-3600 * 25) // > 24h TTL
        let oldDate = now.addingTimeInterval(-600)
        let newerDate = now.addingTimeInterval(-60)

        func makeFile(_ name: String, bytes: Int, mtime: Date) throws -> URL {
            let url = dir.appendingPathComponent(name)
            try Data(repeating: 0x5A, count: bytes).write(to: url)
            try fm.setAttributes([.modificationDate: mtime], ofItemAtPath: url.path)
            return url
        }

        let expiredAtt = try makeFile("rokbot_att_expired.bin", bytes: 100, mtime: expiredDate)
        let expiredLib = try makeFile("rokbot_lib_expired.bin", bytes: 100, mtime: expiredDate)
        let expiredAud = try makeFile("rokbot_aud_expired.m4a", bytes: 100, mtime: expiredDate)
        let expiredQL = try makeFile("ql_expired.pdf", bytes: 100, mtime: expiredDate)
        let unrelatedOld = try makeFile("unrelated_keep.txt", bytes: 500, mtime: expiredDate)
        let activePart = try makeFile("rokbot_att_dl.bin.part-1234", bytes: 500, mtime: newerDate)

        // Fresh managed files totaling 900 bytes (> maxTotalBytes 600, trimmed down to <= lowWaterBytes 400)
        let oldManaged = try makeFile("rokbot_att_old.bin", bytes: 300, mtime: oldDate)
        let midManaged = try makeFile("rokbot_lib_mid.bin", bytes: 300, mtime: oldDate.addingTimeInterval(60))
        let newestManaged = try makeFile("ql_newest.pdf", bytes: 300, mtime: newerDate)

        let removed = TemporaryAttachmentCachePruner.pruneNow(
            in: dir,
            maxAge: 24 * 60 * 60,
            maxTotalBytes: 600,
            lowWaterBytes: 400,
            now: now,
            excluding: []
        )

        #expect(removed == 6) // 4 expired + 2 oldest fresh files (oldManaged, midManaged)
        #expect(fm.fileExists(atPath: expiredAtt.path) == false)
        #expect(fm.fileExists(atPath: expiredLib.path) == false)
        #expect(fm.fileExists(atPath: expiredAud.path) == false)
        #expect(fm.fileExists(atPath: expiredQL.path) == false)
        #expect(fm.fileExists(atPath: oldManaged.path) == false)
        #expect(fm.fileExists(atPath: midManaged.path) == false)

        #expect(fm.fileExists(atPath: newestManaged.path) == true)
        #expect(fm.fileExists(atPath: unrelatedOld.path) == true)
        #expect(fm.fileExists(atPath: activePart.path) == true)
    }
}
