import AVFoundation
import Foundation
import os
import Testing
@testable import RokBotCore

private final class Wave46MockTransport: HTTPTransport, @unchecked Sendable {
    private let requests = OSAllocatedUnfairLock<[URLRequest]>(initialState: [])
    private let handler: @Sendable (URLRequest) throws -> (Int, [String: String], Data)

    init(_ handler: @escaping @Sendable (URLRequest) throws -> (Int, [String: String], Data)) {
        self.handler = handler
    }

    var recordedRequests: [URLRequest] {
        requests.withLock { $0 }
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        requests.withLock { $0.append(request) }
        let (status, headers, data) = try handler(request)
        let resp = HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        )!
        return (data, resp)
    }

    func download(for request: URLRequest, to destinationURL: URL) async throws -> HTTPURLResponse {
        requests.withLock { $0.append(request) }
        let (status, headers, data) = try handler(request)
        let resp = HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        )!
        if (200...299).contains(status) {
            let dir = destinationURL.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            try data.write(to: destinationURL, options: .atomic)
        }
        return resp
    }
}

private final class Wave46TailcatRuntime: TailcatNativeRuntime, @unchecked Sendable {
    private let lock = NSLock()
    var isAvailable: Bool = true
    var startResultURL = "http://127.0.0.1:41234"
    var startCalls = 0
    var stoppedHandles: [Int32] = []
    private var nextHandle: Int32 = 10

    func generateIdentityJSON() -> String? {
        #"{"private":"wave46-priv","public":"wave46-pub"}"#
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
        stoppedHandles.append(handle)
        lock.unlock()
    }
}

private final class Wave46LockedBox<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Value

    init(_ value: Value) {
        self.value = value
    }

    func withValue<T>(_ body: (inout Value) -> T) -> T {
        lock.lock()
        defer { lock.unlock() }
        return body(&value)
    }
}

@Suite("Wave 46: iOS Security, Outbox Reconciliation, Tailcat, Audio & HTTP Client", .serialized)
struct Wave46SecurityAndConcurrencyTests {

    @Test("DoubleSandboxedPreviewPolicy validates exact HTTPS rokbot-preview.local origin and rejects prefix spoofing")
    func doubleSandboxedPreviewOriginValidation() {
        #expect(DoubleSandboxedPreviewPolicy.isAllowedPreviewOrigin(URL(string: "https://rokbot-preview.local/")) == true)
        #expect(DoubleSandboxedPreviewPolicy.isAllowedPreviewOrigin(URL(string: "https://ROKBOT-PREVIEW.LOCAL")) == true)

        #expect(DoubleSandboxedPreviewPolicy.isAllowedPreviewOrigin(URL(string: "https://rokbot-preview.local.attacker.com/")) == false)
        #expect(DoubleSandboxedPreviewPolicy.isAllowedPreviewOrigin(URL(string: "http://rokbot-preview.local/")) == false)
        #expect(DoubleSandboxedPreviewPolicy.isAllowedPreviewOrigin(URL(string: "https://rokbot-preview.local:8443/")) == false)
        #expect(DoubleSandboxedPreviewPolicy.isAllowedPreviewOrigin(URL(string: "https://user@rokbot-preview.local/")) == false)
        #expect(DoubleSandboxedPreviewPolicy.isAllowedPreviewOrigin(URL(string: "https://evil.example/")) == false)

        #expect(
            DoubleSandboxedPreviewPolicy.shouldAllowNavigation(
                url: URL(string: "https://rokbot-preview.local.attacker.com/steal"),
                isMainFrame: true,
                allowInitialLoad: true
            ) == false
        )
        #expect(
            DoubleSandboxedPreviewPolicy.shouldAllowNavigation(
                url: URL(string: "https://rokbot-preview.local.attacker.com/steal"),
                isMainFrame: false,
                allowInitialLoad: false
            ) == false
        )
        #expect(
            DoubleSandboxedPreviewPolicy.shouldAllowNavigation(
                url: URL(string: "https://rokbot-preview.local/"),
                isMainFrame: true,
                allowInitialLoad: true
            ) == true
        )
        #expect(
            DoubleSandboxedPreviewPolicy.shouldAllowNavigation(
                url: URL(string: "about:srcdoc"),
                isMainFrame: false,
                allowInitialLoad: false
            ) == true
        )
        #expect(
            DoubleSandboxedPreviewPolicy.shouldAllowNavigation(
                url: URL(string: "about:blank"),
                isMainFrame: true,
                allowInitialLoad: false
            ) == false
        )
    }

    @MainActor
    @Test("ChatViewModel reconciles outboxEntries on transcript event and on AppSessionViewModel flush")
    func chatViewModelOutboxReconciliation() async throws {
        let transport = Wave46MockTransport { req in
            let path = req.url?.path ?? ""
            if path.contains("/promptStatus") {
                return (200, [:], Data(#"{"accepted":true,"entries":[]}"#.utf8))
            }
            if path.contains("/window") {
                return (200, [:], Data(#"{"entries":[],"nextBeforeSeq":null}"#.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let client = RokBotHTTPClient(
            baseURL: URL(string: "https://paired.example.com"),
            token: "test-token",
            transport: transport
        )
        let secrets = InMemorySecretStore()
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: secrets, store: store)

        session.handleDeepLink(URL(string: "rokbot://connect?url=https%3A%2F%2Fpaired.example.com&token=test-token&auto=1")!)
        await session.confirmPendingConnect()
        #expect(session.isPaired == true)

        // 1. Reconciling an incoming entry by clientNonce removes the item from outboxEntries too
        let vm = ChatViewModel(agentId: "bot-1", session: session)
        let item1 = OutboxItem(
            id: "ob-1",
            agentId: "bot-1",
            clientNonce: "nonce-1",
            prompt: "hello",
            lastError: "offline"
        )
        vm.setOutboxEntriesForTesting([item1])
        #expect(vm.failedOutboxCount == 1)
        #expect(vm.entries.contains(where: { $0.id == "outbox-ob-1" }))

        let ssePayload = JSONValue.object([
            "type": .string("appended"),
            "agentId": .string("bot-1"),
            "entry": .object([
                "kind": .string("message"),
                "id": .string("srv-1"),
                "seq": .number(10),
                "timestampMs": .number(1_700_000_000_000),
                "role": .string("user"),
                "content": .string("hello"),
                "clientNonce": .string("nonce-1"),
            ]),
        ])
        vm.applyTranscriptEventForTesting(
            HostSSEEvent(id: nil, event: "message", channel: "transcript", payload: ssePayload, rawData: "")
        )
        #expect(vm.failedOutboxCount == 0)
        #expect(!vm.entries.contains(where: { $0.id == "outbox-ob-1" }))

        // Even if entries is later replaced without that entry, mergeOutboxIntoEntries must not re-inject a ghost bubble
        vm.applyTranscriptListForTesting([])
        vm.triggerMergeOutboxIntoEntriesForTesting()
        #expect(vm.failedOutboxCount == 0)
        #expect(!vm.entries.contains(where: { $0.id == "outbox-ob-1" }))

        // 2. Outbox flush notification from AppSessionViewModel clears outboxEntries even when server entries array is empty
        let vm2 = ChatViewModel(agentId: "bot-2", session: session)
        session.activeChatAgentId = "bot-2"
        await vm2.onAppear()

        let item2 = OutboxItem(
            id: "ob-2",
            agentId: "bot-2",
            clientNonce: "nonce-2",
            prompt: "retry me",
            attempts: 1,
            nextAttemptAtMs: 0,
            lastError: "timeout"
        )
        await session.enqueueOutbox(item2)
        vm2.setOutboxEntriesForTesting([item2])
        #expect(vm2.failedOutboxCount == 1)

        await session.processOutboxQueue(ignoreBackoff: true)
        #expect(vm2.failedOutboxCount == 0)
        #expect(!vm2.entries.contains(where: { $0.id == "outbox-ob-2" }))
        vm2.onDisappear()
    }

    @MainActor
    @Test("AppSessionViewModel.performAutoConnect resolves Tailcat tunnel before configuring HTTP")
    func performAutoConnectTailcatResolvesTunnelFirst() async throws {
        let rt = Wave46TailcatRuntime()
        rt.startResultURL = "http://127.0.0.1:41555"
        let seenURLs = Wave46LockedBox<[String]>([])
        let transport = Wave46MockTransport { req in
            if let u = req.url?.absoluteString {
                seenURLs.withValue { $0.append(u) }
            }
            let path = req.url?.path ?? ""
            if path == "/healthz" {
                return (200, [:], Data(#"{"ok":true,"initialized":true}"#.utf8))
            }
            if path == "/api/bootstrapSnapshot" {
                return (200, [:], Data(#"{"agents":[]}"#.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let client = RokBotHTTPClient(transport: transport)
        let secrets = InMemorySecretStore()
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(
            http: client,
            secrets: secrets,
            store: store,
            tailcatRuntime: rt
        )

        let tcLink = "tailcat://connect/tc\(String(repeating: "b", count: 42))?port=8000"
        let params = RokBotConnectUriParams(
            url: nil,
            tailcat: tcLink,
            token: "tok-tailcat-auto-1234567890",
            auto: true
        )
        await session.performAutoConnect(params)

        #expect(rt.startCalls == 1)
        #expect(session.isPaired == true)
        #expect(session.isTailcatActive == true)
        #expect(await client.currentBaseURL()?.absoluteString == "http://127.0.0.1:41555")
        let urls = seenURLs.withValue { $0 }
        #expect(urls.contains(where: { $0.hasPrefix("http://127.0.0.1:41555/healthz") }))
        #expect(urls.allSatisfy { !$0.hasPrefix("tailcat://") })
        await session.signOut()
    }

    @Test("TailcatTunnelManager.startAndProbe tears down tunnel handle and throws CancellationError when stop() runs mid-probe")
    func tailcatStartAndProbeStopsHandleOnConcurrentStop() async throws {
        let rt = Wave46TailcatRuntime()
        let mgr = TailcatTunnelManager(runtime: rt, secrets: InMemorySecretStore())
        let link = "tailcat://connect/tc\(String(repeating: "c", count: 42))?port=8000"

        let probeEntered = AsyncStream<Void>.makeStream()
        let releaseProbe = AsyncStream<Void>.makeStream()

        let startTask = Task {
            try await mgr.startAndProbe(link: link, timeoutSeconds: 5) { _ in
                probeEntered.continuation.yield(())
                for await _ in releaseProbe.stream {
                    break
                }
                return true
            }
        }

        for await _ in probeEntered.stream {
            break
        }
        await mgr.stop()
        releaseProbe.continuation.yield(())
        releaseProbe.continuation.finish()

        do {
            _ = try await startTask.value
            Issue.record("Expected CancellationError after stop() during startAndProbe")
        } catch is CancellationError {
            // Expected
        }

        #expect(rt.stoppedHandles == [10])
        #expect(await mgr.currentLocalURL() == nil)
        #expect(await mgr.isFallbackActive() == false)
    }

    @MainActor
    @Test("VoiceCallEngine.applyAudioRoute and AudioHelper audio session operations run off MainActor on audioSessionQueue and deactivate on stop")
    func voiceAudioSessionRunsOffMainAndDeactivates() async throws {
        try await withExclusiveAudioSessionQueue {
            let events = Wave46LockedBox<[(String, Bool)]>([])
            VoiceCallEngine.onAudioSessionQueueEventForTesting = { name, isMain in
                events.withValue { $0.append((name, isMain)) }
            }

            let client = RokBotHTTPClient(baseURL: URL(string: "https://paired.example.com"), token: "tok")
            let engine = VoiceCallEngine(http: client)
            engine.applyAudioRoute(.bluetooth)
            #expect(engine.outputRoute == .bluetooth)
            #expect(engine.isSpeakerOn == false)

            let helper = AudioHelper()
            let wav = VoiceCallToneSynthesizer.synthesizeWAV(kind: .connect)
            try helper.playAudioData(wav, label: "TTS")
            helper.stopPlayback()

            for _ in 0..<50 {
                let count = events.withValue { $0.count }
                if count >= 3 { break }
                try await Task.sleep(nanoseconds: 10_000_000)
            }

            let recorded = events.withValue { $0 }
            #expect(recorded.contains(where: { $0.0 == "applyAudioRoute:bluetooth" && $0.1 == false }))
            #expect(recorded.contains(where: { $0.0 == "playback.activate" && $0.1 == false }))
            #expect(recorded.contains(where: { $0.0 == "playback.stop.deactivate" && $0.1 == false }))
        }
    }

    @Test("RokBotHTTPClient.rewrittenRequest compares parsed origin/port and download helpers fail over Tailcat->direct and invoke onUnauthorized on 401")
    func httpClientRewriteAndDownloadFailoverAndUnauthorized() async throws {
        let tcBase = URL(string: "http://127.0.0.1:4123")!
        let directBase = URL(string: "https://paired.example.com:8443/sub")!
        let transport = Wave46MockTransport { req in
            let url = req.url!
            if url.host == "127.0.0.1" && url.port == 4123 {
                throw URLError(.cannotConnectToHost)
            }
            if url.absoluteString.contains("unauthorized") {
                return (401, [:], Data())
            }
            return (200, ["Content-Type": "application/octet-stream"], Data("hello-bytes".utf8))
        }
        let client = RokBotHTTPClient(transport: transport)
        await client.configureDualPath(directBaseURL: directBase, tailcatBaseURL: tcBase, token: "secret-tok")

        // 1. Port prefix :4123 must NEVER match :41230
        let wrongPortReq = URLRequest(url: URL(string: "http://127.0.0.1:41230/local/files?x=1")!)
        #expect(await client.rewrittenRequestForTesting(wrongPortReq, from: tcBase, to: directBase) == nil)

        // Exact origin & port rewrites cleanly
        let matchingReq = URLRequest(url: URL(string: "http://127.0.0.1:4123/local/files?x=1")!)
        let rewritten = try #require(await client.rewrittenRequestForTesting(matchingReq, from: tcBase, to: directBase))
        #expect(rewritten.url?.absoluteString == "https://paired.example.com:8443/sub/local/files?x=1")

        // 2. downloadURLToTempFile fails over Tailcat -> direct and triggers onTailcatFallback
        let fallbackFired = Wave46LockedBox<Bool>(false)
        await client.setTailcatFailureHandler {
            fallbackFired.withValue { $0 = true }
        }
        let dest1 = FileManager.default.temporaryDirectory.appendingPathComponent("w46-dl-\(UUID().uuidString).bin")
        defer { try? FileManager.default.removeItem(at: dest1) }
        let res1 = try await client.downloadURLToTempFile(
            url: URL(string: "http://127.0.0.1:4123/local/attachments/stream?path=a.bin")!,
            headers: ["Authorization": "Bearer secret-tok"],
            destinationURL: dest1
        )
        #expect(res1.statusCode == 200)
        #expect(try Data(contentsOf: dest1) == Data("hello-bytes".utf8))
        #expect(await client.isUsingTailcat() == false)
        #expect(await client.currentBaseURL() == directBase)
        try await Task.sleep(nanoseconds: 20_000_000)
        #expect(fallbackFired.withValue { $0 } == true)

        // 3. Re-enable tailcat and verify downloadLibraryFileToTempFile also fails over Tailcat -> direct
        await client.configureDualPath(directBaseURL: directBase, tailcatBaseURL: tcBase, token: "secret-tok")
        let libFile = try await client.downloadLibraryFileToTempFile(agentId: "bot-1", name: "wave46-\(UUID().uuidString).txt")
        defer { try? FileManager.default.removeItem(at: libFile) }
        #expect(try Data(contentsOf: libFile) == Data("hello-bytes".utf8))
        #expect(await client.isUsingTailcat() == false)

        // 4. 401 on paired download triggers onUnauthorized; 401 on external URL does NOT
        let unauthCount = Wave46LockedBox<Int>(0)
        await client.setUnauthorizedHandler {
            unauthCount.withValue { $0 += 1 }
        }

        let extDest = FileManager.default.temporaryDirectory.appendingPathComponent("w46-ext401-\(UUID().uuidString).bin")
        defer { try? FileManager.default.removeItem(at: extDest) }
        let extRes = try await client.downloadURLToTempFile(
            url: URL(string: "https://external.example.com/unauthorized.bin")!,
            destinationURL: extDest
        )
        #expect(extRes.statusCode == 401)
        try await Task.sleep(nanoseconds: 20_000_000)
        #expect(unauthCount.withValue { $0 } == 0)

        await #expect(throws: RokBotError.self) {
            _ = try await client.downloadLibraryFileToTempFile(agentId: "bot-1", name: "unauthorized-\(UUID().uuidString).txt")
        }
        try await Task.sleep(nanoseconds: 20_000_000)
        #expect(unauthCount.withValue { $0 } == 1)
    }
}

private actor AudioSessionQueueHookGate {
    static let shared = AudioSessionQueueHookGate()
    private var busy = false
    private var waiters: [CheckedContinuation<Void, Never>] = []

    func acquire() async {
        if !busy {
            busy = true
            return
        }
        await withCheckedContinuation { cont in
            waiters.append(cont)
        }
    }

    func release() {
        if !waiters.isEmpty {
            let next = waiters.removeFirst()
            next.resume()
        } else {
            busy = false
        }
    }
}

@MainActor
func withExclusiveAudioSessionQueue<T>(
    _ body: @MainActor () async throws -> T
) async rethrows -> T {
    await AudioSessionQueueHookGate.shared.acquire()
    await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
        VoiceCallEngine.audioSessionQueue.async { cont.resume() }
    }
    do {
        let value = try await body()
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            VoiceCallEngine.audioSessionQueue.async { cont.resume() }
        }
        VoiceCallEngine.onAudioSessionQueueEventForTesting = nil
        await AudioSessionQueueHookGate.shared.release()
        return value
    } catch {
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            VoiceCallEngine.audioSessionQueue.async { cont.resume() }
        }
        VoiceCallEngine.onAudioSessionQueueEventForTesting = nil
        await AudioSessionQueueHookGate.shared.release()
        throw error
    }
}
