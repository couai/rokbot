import Foundation
import os
import Testing
@testable import RokBotCore

private final class Wave40MockTransport: HTTPTransport, @unchecked Sendable {
    private let handler: @Sendable (URLRequest) async throws -> (Int, Data)

    init(_ handler: @escaping @Sendable (URLRequest) async throws -> (Int, Data)) {
        self.handler = handler
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        let (status, data) = try await handler(request)
        let response = HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        return (data, response)
    }
}

private final class Wave40HangingSSEURLProtocol: URLProtocol, @unchecked Sendable {
    private static let lock = NSLock()
    nonisolated(unsafe) private static var _startCount = 0
    nonisolated(unsafe) private static var _stopCount = 0

    static func reset() {
        lock.lock()
        _startCount = 0
        _stopCount = 0
        lock.unlock()
    }

    static var startCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return _startCount
    }

    static var stopCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return _stopCount
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let attempt = Self.lock.withLock { () -> Int in
            Self._startCount += 1
            return Self._startCount
        }
        let resp = HTTPURLResponse(
            url: request.url!,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "text/event-stream"]
        )!
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
        let payload = "id: ev-\(attempt)\ndata: {\"channel\":\"keepalive\",\"payload\":{\"attempt\":\(attempt)}}\n\n"
        client?.urlProtocol(self, didLoad: Data(payload.utf8))
        // Intentionally never call urlProtocolDidFinishLoading so the stream stays open
        // until cancelled by SSEStreamClient.
    }

    override func stopLoading() {
        Self.lock.withLock {
            Self._stopCount += 1
        }
    }
}

private func makeShortTestWAV(durationSec: Double = 0.25, sampleRate: Double = 16_000) -> Data {
    let count = max(1, Int(durationSec * sampleRate))
    var pcmSamples: [Int16] = []
    pcmSamples.reserveCapacity(count)
    for i in 0..<count {
        let t = Double(i) / sampleRate
        let sample = Int16(sin(2.0 * .pi * 440.0 * t) * 0.1 * Double(Int16.max))
        pcmSamples.append(sample)
    }
    let dataSize = pcmSamples.count * MemoryLayout<Int16>.size
    let byteRate = UInt32(sampleRate) * 2
    var wav = Data(capacity: 44 + dataSize)

    func appendUInt32(_ v: UInt32) {
        var le = v.littleEndian
        wav.append(Data(bytes: &le, count: 4))
    }
    func appendUInt16(_ v: UInt16) {
        var le = v.littleEndian
        wav.append(Data(bytes: &le, count: 2))
    }

    wav.append(contentsOf: "RIFF".utf8)
    appendUInt32(UInt32(36 + dataSize))
    wav.append(contentsOf: "WAVE".utf8)
    wav.append(contentsOf: "fmt ".utf8)
    appendUInt32(16)
    appendUInt16(1)
    appendUInt16(1)
    appendUInt32(UInt32(sampleRate))
    appendUInt32(byteRate)
    appendUInt16(2)
    appendUInt16(16)
    wav.append(contentsOf: "data".utf8)
    appendUInt32(UInt32(dataSize))
    pcmSamples.withUnsafeBytes { raw in
        wav.append(contentsOf: raw)
    }
    return wav
}

@Suite("Wave 40 Lifecycle, SSE Cancellation & Voice Replay Tests", .serialized)
struct Wave40LifecycleAndSseTests {

    @MainActor
    private func makeSession(
        transport: Wave40MockTransport
    ) async throws -> AppSessionViewModel {
        let http = RokBotHTTPClient(
            baseURL: URL(string: "http://host-w40.rokbot-unit-test.invalid"),
            token: "tok-w40",
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: http, secrets: InMemorySecretStore(), store: store)
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(5)
        while session.isBootstrapping && clock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(!session.isBootstrapping)
        session.setPairedForTesting(true)
        session.setHostProfileForTesting(
            HostProfile(
                gatewayUrl: "http://host-w40.rokbot-unit-test.invalid",
                deviceId: "dev-w40",
                user: nil
            )
        )
        return session
    }

    // MARK: - P0 #2: Tokenized Chat Listeners Across NavigationStack Transitions

    @MainActor
    @Test("registerChatListeners / clearChatListeners(token:) ignores stale token when newer view registered")
    func tokenizedClearChatListenersIgnoresStaleToken() async throws {
        let transport = Wave40MockTransport { _ in (200, Data("{}".utf8)) }
        let session = try await makeSession(transport: transport)

        var transcriptHits: [String] = []
        var extrasHits: [String] = []
        var refreshHits: [String] = []
        var receiptHits: [String] = []

        let tokenA = session.registerChatListeners(
            transcript: { _ in transcriptHits.append("A") },
            extras: { _ in extrasHits.append("A") },
            refreshTail: { refreshHits.append("A") },
            optimisticVoiceReceipt: { _, _ in receiptHits.append("A") }
        )
        let tokenB = session.registerChatListeners(
            transcript: { _ in transcriptHits.append("B") },
            extras: { _ in extrasHits.append("B") },
            refreshTail: { refreshHits.append("B") },
            optimisticVoiceReceipt: { _, _ in receiptHits.append("B") }
        )
        #expect(tokenA != tokenB)

        // Stale clear from Chat A must be a no-op across all listener slots and voice receipt callback.
        session.clearChatListeners(token: tokenA)

        await session.handleMainSSE(
            HostSSEEvent(
                id: "1",
                event: nil,
                channel: "transcript",
                payload: .object(["type": .string("snapshot"), "agentId": .string("bot-b"), "entries": .array([])]),
                rawData: "{}"
            )
        )
        await session.handleMainSSE(
            HostSSEEvent(
                id: "2",
                event: nil,
                channel: "custom-extra",
                payload: .object([:]),
                rawData: "{}"
            )
        )
        session.activeChatAgentId = "bot-b"
        session.handleMainSSEConnectionState(.connected)
        session.handleMainSSEConnectionState(.connecting)
        session.handleMainSSEConnectionState(.connected)

        let receipt = VoiceCallReceipt(
            entryId: "vc-1",
            callId: "call-1",
            durationMs: 1200,
            startedAtMs: 1000,
            endedAtMs: 2200
        )
        session.onOptimisticVoiceReceiptCreated?("bot-b", receipt)

        #expect(transcriptHits == ["B"])
        #expect(extrasHits == ["B"])
        #expect(refreshHits == ["B"])
        #expect(receiptHits == ["B"])

        // Matching clear from Chat B tears down everything.
        session.clearChatListeners(token: tokenB)
        await session.handleMainSSE(
            HostSSEEvent(
                id: "3",
                event: nil,
                channel: "transcript",
                payload: .object(["type": .string("snapshot"), "agentId": .string("bot-b"), "entries": .array([])]),
                rawData: "{}"
            )
        )
        #expect(transcriptHits == ["B"])
        #expect(session.onOptimisticVoiceReceiptCreated == nil)
    }

    @MainActor
    @Test("ChatViewModel A->B NavigationStack overlap keeps Chat B SSE and voice receipt listeners intact")
    func chatViewModelOverlapPreservesNewChatListeners() async throws {
        let transport = Wave40MockTransport { req in
            let path = req.url?.path ?? ""
            if path.contains("openAgentWindowed") || path.contains("/agents/") {
                return (200, Data(#"{"entries":[],"hasMore":false}"#.utf8))
            }
            return (200, Data("{}".utf8))
        }
        let session = try await makeSession(transport: transport)

        let chatA = ChatViewModel(agentId: "bot-a", session: session)
        let chatB = ChatViewModel(agentId: "bot-b", session: session)

        await chatA.onAppear()
        await chatB.onAppear()
        // Delayed disappear of Chat A after Chat B has already appeared.
        chatA.onDisappear()

        await session.handleMainSSE(
            HostSSEEvent(
                id: "sse-10",
                event: nil,
                channel: "transcript",
                payload: .object([
                    "type": .string("appended"),
                    "agentId": .string("bot-b"),
                    "entry": .object([
                        "id": .string("msg-b-live"),
                        "kind": .string("message"),
                        "seq": .number(10),
                        "timestampMs": .number(5000),
                        "role": .string("assistant"),
                        "content": .string("Live reply to B")
                    ])
                ]),
                rawData: "{}"
            )
        )

        let receipt = VoiceCallReceipt(
            entryId: "vc-b-1",
            callId: "call-b-1",
            durationMs: 2500,
            startedAtMs: 6000,
            endedAtMs: 8500
        )
        session.onOptimisticVoiceReceiptCreated?("bot-b", receipt)

        #expect(chatB.entries.contains { $0.id == "msg-b-live" })
        #expect(chatB.entries.contains { $0.id == "local-call-call-b-1" && $0.voiceCallReceipt?.callId == "call-b-1" })
        #expect(chatA.entries.isEmpty)

        chatB.onDisappear()
        #expect(session.onOptimisticVoiceReceiptCreated == nil)
    }

    @MainActor
    @Test("clearChatListeners(token:) does not clear externally assigned onOptimisticVoiceReceiptCreated")
    func clearChatListenersDoesNotClobberExternalVoiceReceiptHandler() async throws {
        let transport = Wave40MockTransport { _ in (200, Data("{}".utf8)) }
        let session = try await makeSession(transport: transport)

        let tokenA = session.registerChatListeners(
            transcript: { _ in },
            extras: { _ in },
            optimisticVoiceReceipt: { _, _ in }
        )
        var externalFired = false
        session.onOptimisticVoiceReceiptCreated = { _, _ in
            externalFired = true
        }

        session.clearChatListeners(token: tokenA)
        let receipt = VoiceCallReceipt(
            entryId: "vc-ext",
            callId: "call-ext",
            durationMs: 500,
            startedAtMs: 100,
            endedAtMs: 600
        )
        session.onOptimisticVoiceReceiptCreated?("bot-a", receipt)
        #expect(externalFired)
    }

    // MARK: - P1 #2: SSEStreamClient.streamOnce Structured Cancellation

    @Test("SSEStreamClient unblocks immediately on pause(), reconnectNow(), and stop() without waiting for SilenceWatchdog")
    func sseStreamOnceCancelsPromptlyOnPauseReconnectAndStop() async throws {
        Wave40HangingSSEURLProtocol.reset()
        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [Wave40HangingSSEURLProtocol.self]
        let urlSession = URLSession(configuration: cfg)

        let sse = SSEStreamClient(
            baseURL: URL(string: "http://127.0.0.1:18996")!,
            token: "tok",
            path: "/events",
            silenceTimeoutSeconds: 30.0,
            headerTimeoutSeconds: 5.0,
            session: urlSession
        )

        let stateLock = OSAllocatedUnfairLock(initialState: [SSEConnectionState]())
        let eventLock = OSAllocatedUnfairLock(initialState: 0)

        await sse.setHandlers(
            onEvent: { _ in
                eventLock.withLock { $0 += 1 }
            },
            onState: { state in
                stateLock.withLock { $0.append(state) }
            },
            onUnauthorized: {}
        )

        let clock = ContinuousClock()
        await sse.start()

        // Wait for initial connection & event #1.
        let connectDeadline = clock.now + .seconds(3)
        while eventLock.withLock({ $0 }) < 1 && clock.now < connectDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(eventLock.withLock { $0 } >= 1)
        #expect(Wave40HangingSSEURLProtocol.startCount == 1)

        // 1. reconnectNow() must cancel connection #1 promptly (< 2s vs 30s SilenceWatchdog) and open connection #2.
        let reconnectStart = clock.now
        await sse.reconnectNow()
        let reconnectDeadline = clock.now + .seconds(2)
        while (Wave40HangingSSEURLProtocol.stopCount < 1 || eventLock.withLock({ $0 }) < 2) && clock.now < reconnectDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(reconnectStart.duration(to: clock.now) < .seconds(2))
        #expect(Wave40HangingSSEURLProtocol.stopCount >= 1)
        #expect(Wave40HangingSSEURLProtocol.startCount >= 2)
        #expect(eventLock.withLock { $0 } >= 2)

        // 2. pause() must cancel connection #2 immediately (< 2s vs 30s SilenceWatchdog).
        let pauseStart = clock.now
        let stopsBeforePause = Wave40HangingSSEURLProtocol.stopCount
        await sse.pause()
        let pauseDeadline = clock.now + .seconds(2)
        while (Wave40HangingSSEURLProtocol.stopCount <= stopsBeforePause || stateLock.withLock({ $0.last }) != .paused) && clock.now < pauseDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(pauseStart.duration(to: clock.now) < .seconds(2))
        #expect(Wave40HangingSSEURLProtocol.stopCount > stopsBeforePause)
        #expect(stateLock.withLock({ $0.last }) == .paused)

        // 3. Resume -> open connection #3, then stop() must cancel immediately (< 2s).
        let eventsBeforeResume = eventLock.withLock { $0 }
        await sse.resume(resetSession: false)
        let resumeDeadline = clock.now + .seconds(3)
        while eventLock.withLock({ $0 }) <= eventsBeforeResume && clock.now < resumeDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(eventLock.withLock { $0 } > eventsBeforeResume)

        let stopStart = clock.now
        let stopsBeforeStop = Wave40HangingSSEURLProtocol.stopCount
        await sse.stop()
        let stopDeadline = clock.now + .seconds(2)
        while (Wave40HangingSSEURLProtocol.stopCount <= stopsBeforeStop || stateLock.withLock({ $0.last }) != .disconnected) && clock.now < stopDeadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(stopStart.duration(to: clock.now) < .seconds(2))
        #expect(Wave40HangingSSEURLProtocol.stopCount > stopsBeforeStop)
        #expect(stateLock.withLock({ $0.last }) == .disconnected)
    }

    // MARK: - P1 #5: AudioHelper.playAudioData onFinished & ChatViewModel.replayVoiceTurn Base64 Fallback

    @MainActor
    @Test("AudioHelper.playAudioData invokes onFinished when stopped early and when playback completes")
    func audioHelperPlayAudioDataInvokesOnFinished() async throws {
        try await withExclusiveAudioSessionQueue {
            let helper = AudioHelper()
            let wav = makeShortTestWAV(durationSec: 0.15)

            var earlyStopFired = 0
            try helper.playAudioData(wav, label: "Early stop") {
                earlyStopFired += 1
            }
            #expect(helper.isPlayingTTS)
            helper.stopPlayback()
            #expect(!helper.isPlayingTTS)
            #expect(earlyStopFired == 1)

            var naturalFinishFired = 0
            try helper.playAudioData(wav, label: "Natural finish") {
                naturalFinishFired += 1
            }
            let clock = ContinuousClock()
            let deadline = clock.now + .seconds(2)
            while naturalFinishFired == 0 && clock.now < deadline {
                try await Task.sleep(for: .milliseconds(20))
            }
            #expect(naturalFinishFired == 1)
            #expect(!helper.isPlayingTTS)
        }
    }

    @MainActor
    @Test("ChatViewModel.replayVoiceTurn base64 fallback clears replayingTurnId on natural finish and early stop")
    func replayVoiceTurnBase64FallbackClearsReplayingTurnId() async throws {
        try await withExclusiveAudioSessionQueue {
            let wavB64 = makeShortTestWAV(durationSec: 0.25).base64EncodedString()
            let transport = Wave40MockTransport { req in
                let path = req.url?.path ?? ""
                if path == "/local/voice/replay/stream" {
                    return (404, Data(#"{"error":"not_found"}"#.utf8))
                }
                if path == "/local/voice/replay" {
                    return (200, Data(#"{"audioBase64":"\#(wavB64)","mimeType":"audio/wav"}"#.utf8))
                }
                return (200, Data("{}".utf8))
            }
            let session = try await makeSession(transport: transport)
            let chat = ChatViewModel(agentId: "bot-a", session: session)

            // 1. Natural finish clears replayingTurnId.
            await chat.replayVoiceTurn(speaker: "assistant", text: "Hello", turnId: "turn-natural")
            #expect(chat.replayingTurnId == "turn-natural")

            let clock = ContinuousClock()
            let deadline = clock.now + .seconds(2)
            while chat.replayingTurnId != nil && clock.now < deadline {
                try await Task.sleep(for: .milliseconds(20))
            }
            #expect(chat.replayingTurnId == nil)

            // 2. Switching directly from turn-1 to turn-2 does not let turn-1's stopPlayback wipe turn-2.
            await chat.replayVoiceTurn(speaker: "assistant", text: "First", turnId: "turn-1")
            #expect(chat.replayingTurnId == "turn-1")
            await chat.replayVoiceTurn(speaker: "assistant", text: "Second", turnId: "turn-2")
            #expect(chat.replayingTurnId == "turn-2")

            // 3. Stopping playback early clears replayingTurnId immediately.
            chat.stopReadAloud()
            #expect(chat.replayingTurnId == nil)
        }
    }
}
