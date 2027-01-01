import AVFoundation
import Foundation
import os
import Testing
@testable import RokBotCore

private final class Wave66MockTransport: HTTPTransport, @unchecked Sendable {
    private let handler: @Sendable (URLRequest) async throws -> (Int, Data)
    private let recordedRequests = OSAllocatedUnfairLock<[URLRequest]>(initialState: [])

    init(_ handler: @escaping @Sendable (URLRequest) async throws -> (Int, Data)) {
        self.handler = handler
    }

    var requests: [URLRequest] {
        recordedRequests.withLock { $0 }
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        recordedRequests.withLock { $0.append(request) }
        let (status, data) = try await handler(request)
        let response = HTTPURLResponse(
            url: request.url ?? URL(string: "https://host-a.rokbot-unit-test.invalid")!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        return (data, response)
    }
}

@Suite("Wave 66: Turn 2+ Sample Base, MP3 Epoch Guard, Volatile Cache Reset & Materialized File Read", .serialized)
struct Wave66iOSHardeningTests {

    // MARK: - Helpers

    private func makeOfflinePlaybackPipeline() throws -> (AVAudioEngine, AVAudioPlayerNode, AVAudioFormat) {
        let engine = AVAudioEngine()
        let player = AVAudioPlayerNode()
        let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false)!
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: format)
        try engine.enableManualRenderingMode(.offline, format: format, maximumFrameCount: 4096)
        try engine.start()
        return (engine, player, format)
    }

    private func renderFrames(_ count: AVAudioFrameCount, on audioEngine: AVAudioEngine, format: AVAudioFormat) throws {
        guard let renderBuffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: count) else {
            return
        }
        var remaining = count
        while remaining > 0 {
            let chunk = min(remaining, audioEngine.manualRenderingMaximumFrameCount)
            let status = try audioEngine.renderOffline(chunk, to: renderBuffer)
            if status == .error {
                break
            }
            remaining -= chunk
        }
    }

    @MainActor
    private func makeSession(
        transport: Wave66MockTransport,
        secrets: InMemorySecretStore = InMemorySecretStore()
    ) async throws -> (AppSessionViewModel, InMemorySecretStore, PersistenceStore) {
        let http = RokBotHTTPClient(
            baseURL: URL(string: "https://host-a.rokbot-unit-test.invalid"),
            token: nil,
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(
            http: http,
            secrets: secrets,
            store: store
        )
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(5)
        while session.isBootstrapping && clock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(!session.isBootstrapping)
        return (session, secrets, store)
    }

    @MainActor
    private func seedVolatileState(
        on session: AppSessionViewModel,
        agentId: String = "bot-w66"
    ) async throws {
        // 1. transcriptCacheEntryRevisions
        let entryPayload = JSONValue.object([
            "type": .string("appended"),
            "agentId": .string(agentId),
            "entry": .object([
                "id": .string("entry-\(UUID().uuidString)"),
                "kind": .string("message"),
                "role": .string("assistant"),
                "content": .string("Hello from host"),
                "timestampMs": .number(Date().timeIntervalSince1970 * 1000),
            ]),
        ])
        let sseEvent = HostSSEEvent(id: "1", event: "message", channel: "transcript", payload: entryPayload, rawData: "")
        session.mergeTranscriptEventIntoCache(sseEvent)
        #expect(!(session.transcriptCacheEntryRevisionsForTesting[agentId]?.isEmpty ?? true))

        // 2. lastUserTaskHints
        session.recordUserTaskHint(agentId: agentId, rawUserText: "Deploy the latest release build")
        #expect(session.lastUserTaskHints[agentId] != nil)

        // 3. pendingOptimisticVoiceReceiptsByAgent
        session.voiceCall.setCallIdentityForTesting(agentId: agentId, callId: "call-\(UUID().uuidString)", state: .listening)
        session.voiceCall.handleServerJSON(#"{"type":"conversation.item.input_audio_transcription.completed","transcript":"Check status"}"#)
        session.voiceCallAgentId = agentId
        session.endVoiceCall(ending: "hung-up", showFeedbackIfTurns: false)
        #expect(!(session.pendingOptimisticVoiceReceiptsByAgent[agentId]?.isEmpty ?? true))

        // 4. availableAppUpdate
        await session.checkAppUpdates(force: true)
        #expect(session.availableAppUpdate != nil)

        // 5. lastSyncedHostLocaleKey
        session.setLanguage(.en)
        #expect(session.lastSyncedHostLocaleKeyForTesting != nil)

        // 6. ChatViewModel.suggestionMemoryCache
        let chatVM = ChatViewModel(agentId: agentId, session: session)
        await chatVM.loadSuggestionsIfNeeded(force: false, isPrefetch: false)
        #expect(ChatViewModel.suggestionMemoryCacheCountForTesting > 0)
    }

    @MainActor
    private func assertVolatileStateCleared(on session: AppSessionViewModel) {
        #expect(session.transcriptCacheEntryRevisionsForTesting.isEmpty)
        #expect(session.lastUserTaskHints.isEmpty)
        #expect(session.pendingOptimisticVoiceReceiptsByAgent.isEmpty)
        #expect(session.availableAppUpdate == nil)
        #expect(session.lastSyncedHostLocaleKeyForTesting == nil)
        #expect(ChatViewModel.suggestionMemoryCacheCountForTesting == 0)
    }

    // MARK: - P1 #1: VoiceCallEngine Turn 2+ playedSampleFramesBase & MP3 playbackEpoch

    @MainActor
    @Test("P1-1: Turn 2+ without barge-in captures playedSampleFramesBase on first buffer so barge-in reports accurate audio_end_ms")
    func turn2CapturesPlayedSampleFramesBaseWithoutPriorBargeIn() async throws {
        let (audioEngine, player, format) = try makeOfflinePlaybackPipeline()
        defer {
            player.stop()
            audioEngine.stop()
        }

        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        engine.setCallIdentityForTesting(agentId: "bot-w66", callId: "call-w66-t2", state: .listening)
        engine.setAudioEngineForTesting(audioEngine, player: player)

        var truncateEvents: [(itemId: String?, audioEndMs: Int)] = []
        engine.onOutboundEventForTesting = { payload in
            if (payload["type"] as? String) == "conversation.item.truncate" {
                truncateEvents.append((
                    itemId: payload["item_id"] as? String,
                    audioEndMs: payload["audio_end_ms"] as? Int ?? -1
                ))
            }
        }

        // Turn 1: 1000ms PCM (48,000 bytes = 24,000 frames at 24kHz). Complete normally without barge-in.
        let pcm1000ms = Data(repeating: 0x0A, count: 48_000).base64EncodedString()
        engine.processServerEventJSON(#"{"type":"response.created","response":{"id":"resp-1"}}"#)
        engine.processServerEventJSON(#"{"type":"response.audio.delta","response_id":"resp-1","item_id":"item-1","delta":"\#(pcm1000ms)"}"#)
        engine.processServerEventJSON(#"{"type":"response.done","response":{"id":"resp-1"},"item":{"id":"item-1"}}"#)
        let turn1Completion = try #require(engine.lastScheduledPCMCompletionForTesting)

        try renderFrames(24_000, on: audioEngine, format: format)
        turn1Completion()
        for _ in 0..<40 {
            if engine.pendingPCMBufferCountForTesting == 0 && engine.state == .listening {
                break
            }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(engine.state == .listening)

        // Simulate 500ms (12,000 frames) of idle player clock advancement between Turn 1 and Turn 2.
        try renderFrames(12_000, on: audioEngine, format: format)

        // Turn 2: schedule 1000ms PCM -> must capture playedSampleFramesBase == 36,000 before adding Turn 2 frames.
        engine.processServerEventJSON(#"{"type":"response.created","response":{"id":"resp-2"}}"#)
        engine.processServerEventJSON(#"{"type":"response.audio.delta","response_id":"resp-2","item_id":"item-2","delta":"\#(pcm1000ms)"}"#)
        #expect(engine.playedSampleFramesBaseForTesting == 36_000)

        // Render only 6,000 frames (250ms) of Turn 2, then interrupt.
        try renderFrames(6_000, on: audioEngine, format: format)
        engine.interruptAssistant()

        #expect(truncateEvents.count == 1)
        #expect(truncateEvents[0].itemId == "item-2")
        // 6,000 / 24,000 * 1000 == 250ms (previously would have reported 1000ms due to cumulative sampleTime 42,000).
        #expect((200...300).contains(truncateEvents[0].audioEndMs))

        _ = engine.stopCall(ending: "test-done", recordReceipt: false, playChimeSound: false)
    }

    @MainActor
    @Test("P1-1: playNextMP3FromQueue drops stale decoded chunk when playbackEpoch changes mid-decode")
    func mp3QueueDropsStaleDecodedChunkOnPlaybackEpochChange() async throws {
        let (audioEngine, player, _) = try makeOfflinePlaybackPipeline()
        defer {
            player.stop()
            audioEngine.stop()
        }

        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        engine.setCallIdentityForTesting(agentId: "bot-w66", callId: "call-w66-mp3", state: .listening)
        engine.setAudioEngineForTesting(audioEngine, player: player)

        let wavB64 = VoiceCallToneSynthesizer.synthesizeWAV(kind: .connect).base64EncodedString()

        // Turn 1 starts async WAV/MP3 decode on detached task.
        engine.processServerEventJSON(#"{"type":"response.created","response":{"id":"resp-mp3-1"}}"#)
        engine.processServerEventJSON(#"{"type":"response.audio.mp3","response_id":"resp-mp3-1","item_id":"item-mp3-1","audio":"\#(wavB64)"}"#)
        let epochDuringDecode = engine.playbackEpochForTesting

        // Turn 2 starts immediately via response.created (bumps playbackEpoch without stopMP3Playback).
        engine.processServerEventJSON(#"{"type":"response.created","response":{"id":"resp-mp3-2"}}"#)
        #expect(engine.playbackEpochForTesting > epochDuringDecode)

        // Let the Turn 1 detached decode complete.
        try await Task.sleep(nanoseconds: 150_000_000)

        // Stale Turn 1 decoded buffer must NOT be scheduled into Turn 2.
        #expect(engine.pendingPCMBufferCountForTesting == 0)
        #expect(engine.scheduledAudioBytesForTesting == 0)

        // Subsequent Turn 2 audio still decodes and schedules cleanly (isDecodingMP3 not wedged).
        engine.processServerEventJSON(#"{"type":"response.audio.mp3","response_id":"resp-mp3-2","item_id":"item-mp3-2","audio":"\#(wavB64)"}"#)
        for _ in 0..<50 {
            if engine.pendingPCMBufferCountForTesting > 0 { break }
            try await Task.sleep(nanoseconds: 15_000_000)
        }
        #expect(engine.pendingPCMBufferCountForTesting > 0)
        #expect(engine.scheduledAudioBytesForTesting > 0)

        _ = engine.stopCall(ending: "test-done", recordReceipt: false, playChimeSound: false)
    }

    // MARK: - P1 #2: Weak Session Capture in Notification Callback

    @MainActor
    @Test("P1-2: onIncomingNotification weak session capture does not create a retain cycle")
    func onIncomingNotificationDoesNotRetainSession() async throws {
        let transport = Wave66MockTransport { _ in (200, Data(#"{"ok":true}"#.utf8)) }
        weak var weakSession: AppSessionViewModel?

        do {
            let (session, _, _) = try await makeSession(transport: transport)
            weakSession = session
            session.onIncomingNotification = { [weak session] _ in
                _ = session?.isPaired
            }
            #expect(weakSession != nil)
        }

        // Allow any SwiftUI/Observation/Task cleanup to drain.
        for _ in 0..<10 {
            if weakSession == nil { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(weakSession == nil)
    }

    // MARK: - P1 #3: Per-Account Volatile State Cleanup Across switchAccount, signOut, and login

    @MainActor
    @Test("P1-3: switchAccount, signOut, and login(wasPaired) clear all volatile session caches")
    func volatileCachesClearedAcrossSessionBoundaries() async throws {
        ChatViewModel.clearSuggestionMemoryCache()
        defer { ChatViewModel.clearSuggestionMemoryCache() }

        let transport = Wave66MockTransport { req in
            let path = req.url?.path ?? ""
            let host = req.url?.host ?? ""
            if path.contains("connect/login") {
                if host.contains("host-b") {
                    return (
                        200,
                        Data(#"{"deviceId":"dev-b","token":"tok-b","gatewayUrl":"https://host-b.rokbot-unit-test.invalid","user":{"username":"bob","displayName":"Bob","role":"admin"}}"#.utf8)
                    )
                }
                return (
                    200,
                    Data(#"{"deviceId":"dev-a","token":"tok-a","gatewayUrl":"https://host-a.rokbot-unit-test.invalid","user":{"username":"alice","displayName":"Alice","role":"admin"}}"#.utf8)
                )
            }
            if path.contains("/local/updates/ios.json") {
                return (
                    200,
                    Data(#"{"platform":"ios","version":"99.0.0","build":9999}"#.utf8)
                )
            }
            if path == "/local/suggestions" {
                return (
                    200,
                    Data(#"{"enabled":true,"aiEnabled":true,"source":"model","aiSuggestions":["Next step"]}"#.utf8)
                )
            }
            if path == "/api/getHostSettings" {
                return (200, Data(#"{"osLocale":"en"}"#.utf8))
            }
            if path == "/api/listAgents" {
                return (200, Data(#"{"agents":[]}"#.utf8))
            }
            return (200, Data(#"{"ok":true}"#.utf8))
        }

        let (session, _, _) = try await makeSession(transport: transport)

        // Login to Host A, then Host B so both exist in savedAccounts.
        try await session.login(
            hostURLString: "https://host-a.rokbot-unit-test.invalid",
            username: "alice",
            password: "pw",
            preferTailcat: false
        )
        let accountA = try #require(session.savedAccounts.first(where: { $0.hostUrl.contains("host-a") }))

        try await session.login(
            hostURLString: "https://host-b.rokbot-unit-test.invalid",
            username: "bob",
            password: "pw",
            preferTailcat: false
        )
        let accountB = try #require(session.savedAccounts.first(where: { $0.hostUrl.contains("host-b") }))

        // 1. Seed on Host B, then switchAccount(accountA) -> must clear all volatile state.
        try await seedVolatileState(on: session, agentId: "bot-b")
        #expect(await session.switchAccount(accountA) == true)
        assertVolatileStateCleared(on: session)

        // 2. Seed on Host A, then login() while wasPaired to Host B -> must clear all volatile state.
        try await seedVolatileState(on: session, agentId: "bot-a")
        try await session.login(
            hostURLString: "https://host-b.rokbot-unit-test.invalid",
            username: "bob",
            password: "pw",
            preferTailcat: false
        )
        assertVolatileStateCleared(on: session)

        // 3. Seed on Host B, switch to A and seed again, then signOut() -> must clear all volatile state.
        #expect(await session.switchAccount(accountB) == true)
        try await seedVolatileState(on: session, agentId: "bot-b2")
        await session.signOut(revokeOnHost: false)
        assertVolatileStateCleared(on: session)
    }

    // MARK: - P2 #5: Materialized Bounded File Read

    @Test("P2-5: readBoundedFileOffMain materializes Data in memory so deleting temp file in defer causes no SIGBUS or truncation")
    func readBoundedFileOffMainMaterializesBytesBeforeDelete() async throws {
        let fm = FileManager.default
        let tempURL = fm.temporaryDirectory.appendingPathComponent("rokbot-w66-upload-\(UUID().uuidString).bin")
        defer { try? fm.removeItem(at: tempURL) }

        let byteCount = 512 * 1024 // 512 KiB (> page size so mmap would fault after unlink if unmaterialized)
        var payload = Data(count: byteCount)
        payload.withUnsafeMutableBytes { raw in
            guard let ptr = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
            for i in 0..<byteCount {
                ptr[i] = UInt8((i * 31 + 7) & 0xFF)
            }
        }
        try payload.write(to: tempURL, options: .atomic)

        let readData = try await LibraryUploadLimit.readBoundedFileOffMain(
            at: tempURL,
            securityScoped: false,
            deleteTempFileOnFinish: true,
            maxBytes: LibraryUploadLimit.maxFileBytes
        )

        // File was deleted in defer before return, yet all bytes remain safely readable in memory.
        #expect(fm.fileExists(atPath: tempURL.path) == false)
        #expect(readData.count == byteCount)
        #expect(readData == payload)

        // Also enforce maxBytes limit.
        try payload.write(to: tempURL, options: .atomic)
        await #expect(throws: LibraryUploadLimit.ReadError.fileTooLarge(actualBytes: Int64(byteCount), maxBytes: 1024)) {
            _ = try await LibraryUploadLimit.readBoundedFileOffMain(
                at: tempURL,
                deleteTempFileOnFinish: true,
                maxBytes: 1024
            )
        }
        #expect(fm.fileExists(atPath: tempURL.path) == false)
    }
}
