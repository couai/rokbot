import Foundation
import os
import Testing
@testable import RokBotCore

private final class Wave61MockTransport: HTTPTransport, @unchecked Sendable {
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

private final class Wave61SlowTailcatRuntime: TailcatNativeRuntime, @unchecked Sendable {
    private let lock = NSLock()
    var isAvailable: Bool = true
    var startResultURL = "http://127.0.0.1:42661"
    var startCalls = 0
    var stopCalls = 0
    private var nextHandle: Int32 = 61

    func generateIdentityJSON() -> String? {
        #"{"private":"w61-priv","public":"w61-pub"}"#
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

@Suite("Wave 61: iOS Transcript/Favicon/Preview/VNC Cache Isolation, Tailcat Background Guard & Off-Main Dictation", .serialized)
struct Wave61iOSHardeningTests {

    @MainActor
    private func makeSession(
        transport: Wave61MockTransport,
        secrets: InMemorySecretStore = InMemorySecretStore(),
        tailcatRuntime: (any TailcatNativeRuntime)? = nil,
        mediaDiskCache: MediaDiskCache = .shared,
        temporaryAttachmentDirectory: URL = FileManager.default.temporaryDirectory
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
            store: store,
            tailcatRuntime: tailcatRuntime,
            mediaDiskCache: mediaDiskCache,
            temporaryAttachmentDirectory: temporaryAttachmentDirectory
        )
        let clock = ContinuousClock()
        let deadline = clock.now + .seconds(5)
        while session.isBootstrapping && clock.now < deadline {
            try await Task.sleep(for: .milliseconds(10))
        }
        #expect(!session.isBootstrapping)
        return (session, secrets, store)
    }

    private func makeSyntheticWAVWithFLLR(pcmByteCount: Int) -> (fullFile: Data, expectedPCM: Data) {
        let pcm = Data((0..<pcmByteCount).map { UInt8(($0 * 7) & 0xFF) })
        let sampleRate: UInt32 = 16_000
        let channels: UInt16 = 1
        let bitsPerSample: UInt16 = 16
        let byteRate = sampleRate * UInt32(channels) * UInt32(bitsPerSample / 8)
        let blockAlign = channels * (bitsPerSample / 8)
        let fllrPayload = Data(repeating: 0x00, count: 64)
        let dataSize = UInt32(pcm.count)
        let riffSize = UInt32(4 + 24 + 8 + fllrPayload.count + 8 + pcm.count)

        var raw = Data(capacity: Int(riffSize + 8))
        raw.append(contentsOf: [0x52, 0x49, 0x46, 0x46]) // RIFF
        withUnsafeBytes(of: riffSize.littleEndian) { raw.append(contentsOf: $0) }
        raw.append(contentsOf: [0x57, 0x41, 0x56, 0x45]) // WAVE
        raw.append(contentsOf: [0x66, 0x6D, 0x74, 0x20]) // fmt
        withUnsafeBytes(of: UInt32(16).littleEndian) { raw.append(contentsOf: $0) }
        withUnsafeBytes(of: UInt16(1).littleEndian) { raw.append(contentsOf: $0) }
        withUnsafeBytes(of: channels.littleEndian) { raw.append(contentsOf: $0) }
        withUnsafeBytes(of: sampleRate.littleEndian) { raw.append(contentsOf: $0) }
        withUnsafeBytes(of: byteRate.littleEndian) { raw.append(contentsOf: $0) }
        withUnsafeBytes(of: blockAlign.littleEndian) { raw.append(contentsOf: $0) }
        withUnsafeBytes(of: bitsPerSample.littleEndian) { raw.append(contentsOf: $0) }
        raw.append(contentsOf: [0x46, 0x4C, 0x4C, 0x52]) // FLLR padding chunk
        withUnsafeBytes(of: UInt32(fllrPayload.count).littleEndian) { raw.append(contentsOf: $0) }
        raw.append(fllrPayload)
        raw.append(contentsOf: [0x64, 0x61, 0x74, 0x61]) // data
        withUnsafeBytes(of: dataSize.littleEndian) { raw.append(contentsOf: $0) }
        raw.append(pcm)
        return (raw, pcm)
    }

    // MARK: - P1 #4 & P1 #5: Host-scoped VoiceMemoTranscriptCache key & Session Cleanup Hooks

    @Test("P1-4: voiceMemoTranscriptCacheKey scopes transcripts by hostKey and normalizes empty hosts")
    func voiceMemoTranscriptCacheKeyIsHostScoped() async {
        let clientA = RokBotHTTPClient(baseURL: URL(string: "HTTPS://Alpha.Example.COM/"), token: "tok-a")
        let clientB = RokBotHTTPClient(baseURL: URL(string: "https://beta.example.com"), token: "tok-b")
        let unpaired = RokBotHTTPClient(baseURL: nil, token: nil)

        let keyA = MediaDiskCache.voiceMemoTranscriptCacheKey(
            hostKey: clientA.currentHostCacheKeySync(),
            agentId: "bot-1",
            path: "/audio/memo.m4a",
            name: "memo.m4a",
            memoId: "memo-1"
        )
        let keyB = MediaDiskCache.voiceMemoTranscriptCacheKey(
            hostKey: clientB.currentHostCacheKeySync(),
            agentId: "bot-1",
            path: "/audio/memo.m4a",
            name: "memo.m4a",
            memoId: "memo-1"
        )
        let keyUnpaired = MediaDiskCache.voiceMemoTranscriptCacheKey(
            hostKey: unpaired.currentHostCacheKeySync(),
            agentId: "bot-1",
            path: nil,
            name: nil,
            memoId: "memo-1"
        )

        #expect(keyA != keyB)
        #expect(keyA == "https://alpha.example.com|bot-1:/audio/memo.m4a")
        #expect(keyB == "https://beta.example.com|bot-1:/audio/memo.m4a")
        #expect(keyUnpaired == "default|bot-1:memo-1")
    }

    @MainActor
    @Test("P1-4/P1-5/P2-4: TemporaryAttachmentCachePruner.clearAll removes managed temp files and session transitions clear caches")
    func temporaryAttachmentClearAllAndSessionTransitions() async throws {
        let fm = FileManager.default
        let isolatedDir = fm.temporaryDirectory.appendingPathComponent("rokbot-w61-pruner-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: isolatedDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: isolatedDir) }

        let managedNames = [
            "rokbot_att_sample.png",
            "rokbot_att_vid_sample.mp4",
            "rokbot_att_inflight.bin.part-999",
            "rokbot_lib_doc.pdf",
            "rokbot_aud_voice.m4a",
            "ql_preview.txt",
        ]
        for name in managedNames {
            try Data("payload".utf8).write(to: isolatedDir.appendingPathComponent(name))
        }
        let unrelatedFile = isolatedDir.appendingPathComponent("keep_user_note.txt")
        try Data("keep".utf8).write(to: unrelatedFile)

        let removedCount = TemporaryAttachmentCachePruner.clearAll(in: isolatedDir)
        #expect(removedCount == managedNames.count)
        for name in managedNames {
            #expect(fm.fileExists(atPath: isolatedDir.appendingPathComponent(name).path) == false)
        }
        #expect(fm.fileExists(atPath: unrelatedFile.path) == true)

        // Also verify AppSessionViewModel.switchAccount & signOut invoke TemporaryAttachmentCachePruner.clearAll()
        // on FileManager.default.temporaryDirectory as well as mediaCacheCleanupHandler & sessionBoundaryResetHandler.
        let transport = Wave61MockTransport { req in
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
            if path == "/api/listAgents" {
                return (200, Data(#"{"agents":[]}"#.utf8))
            }
            return (200, Data(#"{"ok":true}"#.utf8))
        }

        let sessionTmpDir = fm.temporaryDirectory.appendingPathComponent("rokbot-w61-session-tmp-\(UUID().uuidString)", isDirectory: true)
        try fm.createDirectory(at: sessionTmpDir, withIntermediateDirectories: true)
        defer { try? fm.removeItem(at: sessionTmpDir) }

        let (session, _, _) = try await makeSession(
            transport: transport,
            temporaryAttachmentDirectory: sessionTmpDir
        )
        var mediaCleanupCount = 0
        var boundaryResetCount = 0
        session.mediaCacheCleanupHandler = {
            mediaCleanupCount += 1
        }
        session.sessionBoundaryResetHandler = {
            boundaryResetCount += 1
        }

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

        let seededTmp = sessionTmpDir.appendingPathComponent("rokbot_att_w61_switch_\(UUID().uuidString).bin")
        defer { try? fm.removeItem(at: seededTmp) }
        try Data("secret-att".utf8).write(to: seededTmp)
        #expect(fm.fileExists(atPath: seededTmp.path) == true)

        let mediaBeforeSwitch = mediaCleanupCount
        let boundaryBeforeSwitch = boundaryResetCount
        let switched = await session.switchAccount(accountA)
        #expect(switched == true)
        #expect(mediaCleanupCount == mediaBeforeSwitch + 1)
        #expect(boundaryResetCount == boundaryBeforeSwitch + 1)
        #expect(fm.fileExists(atPath: seededTmp.path) == false)

        // Switch to B and verify signOut also clears managed tmp + fires both handlers.
        #expect(await session.switchAccount(accountB) == true)
        let seededSignOutTmp = sessionTmpDir.appendingPathComponent("rokbot_att_w61_signout_\(UUID().uuidString).bin")
        defer { try? fm.removeItem(at: seededSignOutTmp) }
        try Data("secret-att-2".utf8).write(to: seededSignOutTmp)

        let mediaBeforeSignOut = mediaCleanupCount
        let boundaryBeforeSignOut = boundaryResetCount
        await session.signOut(revokeOnHost: false)
        #expect(mediaCleanupCount == mediaBeforeSignOut + 1)
        #expect(boundaryResetCount == boundaryBeforeSignOut + 1)
        #expect(fm.fileExists(atPath: seededSignOutTmp.path) == false)
    }

    // MARK: - P2 #5: Guard isForegroundScene & Account Identity Before Resuming SSE in scheduleTailcatActivation

    @MainActor
    @Test("P2-5: scheduleTailcatActivation does not resume SSE or enable Tailcat when backgrounded mid-probe")
    func scheduleTailcatActivationGuardsForegroundScene() async throws {
        let tcLink = "tailcat://connect/tc\(String(repeating: "e", count: 42))?port=8000"
        let runtime = Wave61SlowTailcatRuntime()
        runtime.startResultURL = "http://127.0.0.1:42661"

        let probeEntered = OSAllocatedUnfairLock<Bool>(initialState: false)
        let releaseProbe = OSAllocatedUnfairLock<Bool>(initialState: false)

        let transport = Wave61MockTransport { req in
            let path = req.url?.path ?? ""
            let host = req.url?.host ?? ""
            if host == "127.0.0.1" && path == "/healthz" {
                probeEntered.withLock { $0 = true }
                while !releaseProbe.withLock({ $0 }) {
                    try await Task.sleep(nanoseconds: 10_000_000)
                }
                return (200, Data(#"{"ok":true}"#.utf8))
            }
            if path.contains("connect/login") {
                return (
                    200,
                    Data(#"{"deviceId":"dev-tc","token":"tok-tc-1234567890","gatewayUrl":"https://host-a.rokbot-unit-test.invalid","user":{"username":"alice","displayName":"Alice","role":"admin"}}"#.utf8)
                )
            }
            if path == "/api/listAgents" {
                return (200, Data(#"{"agents":[]}"#.utf8))
            }
            return (200, Data(#"{"ok":true}"#.utf8))
        }

        let (session, _, _) = try await makeSession(transport: transport, tailcatRuntime: runtime)
        try await session.login(
            hostURLString: "https://host-a.rokbot-unit-test.invalid",
            username: "alice",
            password: "pw",
            preferTailcat: true,
            explicitTailcatLink: tcLink
        )

        for _ in 0..<100 {
            if probeEntered.withLock({ $0 }) { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(probeEntered.withLock { $0 } == true)

        // User backgrounds the app before startAndProbe finishes.
        session.handleScenePhase(.background)
        #expect(session.isForegroundScene == false)
        for _ in 0..<50 {
            let status = await session.sseStreamStatusForTesting()
            if status.mainPaused == true && status.notifPaused == true { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }

        let stopsBeforeRelease = runtime.stopCalls
        releaseProbe.withLock { $0 = true }

        for _ in 0..<50 {
            if runtime.stopCalls > stopsBeforeRelease { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }

        // Tailcat must be stopped, SSE streams must remain paused on directURL, and isTailcatActive must remain false.
        #expect(runtime.stopCalls > stopsBeforeRelease)
        #expect(session.isTailcatActive == false)
        #expect(await session.tailcat.currentLocalURL() == nil)
        #expect(await session.http.currentBaseURL()?.host == "host-a.rokbot-unit-test.invalid")
        let sseAfterBg = await session.sseStreamStatusForTesting()
        #expect(sseAfterBg.mainPaused == true)
        #expect(sseAfterBg.notifPaused == true)
        #expect(sseAfterBg.mainBaseURL?.host == "host-a.rokbot-unit-test.invalid")
        #expect(sseAfterBg.notifBaseURL?.host == "host-a.rokbot-unit-test.invalid")

        // Returning to foreground re-schedules Tailcat activation and resumes SSE onto Tailcat localURL.
        session.handleScenePhase(.active)
        #expect(session.isForegroundScene == true)
        for _ in 0..<100 {
            if session.isTailcatActive { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(session.isTailcatActive == true)
        let sseAfterFg = await session.sseStreamStatusForTesting()
        #expect(sseAfterFg.mainPaused == false)
        #expect(sseAfterFg.notifPaused == false)
        #expect(sseAfterFg.mainBaseURL?.absoluteString == "http://127.0.0.1:42661")
        #expect(sseAfterFg.notifBaseURL?.absoluteString == "http://127.0.0.1:42661")

        await session.signOut(revokeOnHost: false)
    }

    @MainActor
    @Test("P2-5: scheduleTailcatActivation stops tunnel and aborts if user signs out mid-probe")
    func scheduleTailcatActivationAbortsOnSignOutMidProbe() async throws {
        let tcLink = "tailcat://connect/tc\(String(repeating: "f", count: 42))?port=8000"
        let runtime = Wave61SlowTailcatRuntime()
        runtime.startResultURL = "http://127.0.0.1:42662"

        let probeEntered = OSAllocatedUnfairLock<Bool>(initialState: false)
        let releaseProbe = OSAllocatedUnfairLock<Bool>(initialState: false)

        let transport = Wave61MockTransport { req in
            let path = req.url?.path ?? ""
            let host = req.url?.host ?? ""
            if host == "127.0.0.1" && path == "/healthz" {
                probeEntered.withLock { $0 = true }
                while !releaseProbe.withLock({ $0 }) {
                    try await Task.sleep(nanoseconds: 10_000_000)
                }
                return (200, Data(#"{"ok":true}"#.utf8))
            }
            if path.contains("connect/login") {
                return (
                    200,
                    Data(#"{"deviceId":"dev-tc","token":"tok-tc-1234567890","gatewayUrl":"https://host-a.rokbot-unit-test.invalid","user":{"username":"alice","displayName":"Alice","role":"admin"}}"#.utf8)
                )
            }
            return (200, Data(#"{"ok":true}"#.utf8))
        }

        let (session, _, _) = try await makeSession(transport: transport, tailcatRuntime: runtime)
        try await session.login(
            hostURLString: "https://host-a.rokbot-unit-test.invalid",
            username: "alice",
            password: "pw",
            preferTailcat: true,
            explicitTailcatLink: tcLink
        )

        for _ in 0..<100 {
            if probeEntered.withLock({ $0 }) { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(probeEntered.withLock { $0 } == true)

        await session.signOut(revokeOnHost: false)
        #expect(session.isPaired == false)

        let stopsBeforeRelease = runtime.stopCalls
        releaseProbe.withLock { $0 = true }
        for _ in 0..<50 {
            if runtime.stopCalls > stopsBeforeRelease { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }

        #expect(runtime.stopCalls > stopsBeforeRelease)
        #expect(session.isPaired == false)
        #expect(session.isTailcatActive == false)
        #expect(await session.tailcat.currentLocalURL() == nil)
        #expect(await session.http.currentBaseURL() == nil)
    }

    // MARK: - P2 #6: Off-Main Dictation WAV Snapshot & Stop File Read / Base64 Encoding

    @MainActor
    @Test("P2-6: AudioHelper snapshotDictationWavData/Base64 and stopDictationRecordingAsync/WavBase64 run file I/O and base64 off MainActor")
    func dictationSnapshotAndStopRunOffMainActor() async throws {
        try await withExclusiveAudioSessionQueue {
            let events = OSAllocatedUnfairLock<[(String, Bool)]>(initialState: [])
            AudioHelper.onDictationIOEventForTesting = { name, isMain in
                events.withLock { $0.append((name, isMain)) }
            }
            defer { AudioHelper.onDictationIOEventForTesting = nil }

            let (rawFile, expectedPCM) = makeSyntheticWAVWithFLLR(pcmByteCount: 16_000)
            let tempURL = FileManager.default.temporaryDirectory
                .appendingPathComponent("rokbot-w61-dict-\(UUID().uuidString).wav")
            try rawFile.write(to: tempURL)
            defer { try? FileManager.default.removeItem(at: tempURL) }

            let helper = AudioHelper()
            helper.setDictationTempFileForTesting(tempURL, isRecording: true)

            // 1. snapshotDictationWavData() reads and builds 44-byte RIFF/WAVE header off MainActor.
            let wav = try #require(await helper.snapshotDictationWavData())
            #expect(wav.count == 44 + expectedPCM.count)
            #expect(wav.subdata(in: 0..<4) == Data("RIFF".utf8))
            #expect(wav.subdata(in: 8..<12) == Data("WAVE".utf8))
            #expect(wav.subdata(in: 36..<40) == Data("data".utf8))
            #expect(wav.subdata(in: 44..<wav.count) == expectedPCM)

            // 2. snapshotDictationWavBase64 respects minByteCount and encodes base64 off MainActor.
            let skipped = await helper.snapshotDictationWavBase64(minByteCount: wav.count + 1)
            #expect(skipped == nil)

            let snap = try #require(await helper.snapshotDictationWavBase64(minByteCount: wav.count))
            #expect(snap.byteCount == wav.count)
            #expect(Data(base64Encoded: snap.base64) == wav)

            let snapshotEvents = events.withLock { $0 }
            #expect(snapshotEvents.contains(where: { $0.0 == "dictation.snapshot.read" && $0.1 == false }))
            #expect(snapshotEvents.contains(where: { $0.0 == "dictation.snapshot.wavHeader" && $0.1 == false }))
            #expect(snapshotEvents.contains(where: { $0.0 == "dictation.snapshot.base64" && $0.1 == false }))
            #expect(snapshotEvents.allSatisfy { !$0.1 })

            // 3. stopDictationWavBase64 skips base64 when cached byteCount matches, and otherwise encodes off MainActor + removes file.
            events.withLock { $0.removeAll() }
            let matched = try #require(await helper.stopDictationWavBase64(skipBase64IfByteCountEquals: rawFile.count))
            #expect(matched.byteCount == rawFile.count)
            #expect(matched.base64 == nil)
            #expect(helper.isRecording == false)
            #expect(FileManager.default.fileExists(atPath: tempURL.path) == false)
            let stopSkipEvents = events.withLock { $0 }
            #expect(stopSkipEvents.contains(where: { $0.0 == "dictation.stop.read" && $0.1 == false }))
            #expect(!stopSkipEvents.contains(where: { $0.0 == "dictation.stop.base64" }))

            // Re-seed for full stopDictationWavBase64 + stopDictationRecordingAsync verification.
            let tempURL2 = FileManager.default.temporaryDirectory
                .appendingPathComponent("rokbot-w61-dict2-\(UUID().uuidString).wav")
            try rawFile.write(to: tempURL2)
            defer { try? FileManager.default.removeItem(at: tempURL2) }
            events.withLock { $0.removeAll() }

            helper.setDictationTempFileForTesting(tempURL2, isRecording: true)
            let fullStop = try #require(await helper.stopDictationWavBase64(skipBase64IfByteCountEquals: nil))
            #expect(fullStop.byteCount == rawFile.count)
            let b64 = try #require(fullStop.base64)
            #expect(Data(base64Encoded: b64) == rawFile)
            #expect(FileManager.default.fileExists(atPath: tempURL2.path) == false)
            let fullStopEvents = events.withLock { $0 }
            #expect(fullStopEvents.contains(where: { $0.0 == "dictation.stop.read" && $0.1 == false }))
            #expect(fullStopEvents.contains(where: { $0.0 == "dictation.stop.base64" && $0.1 == false }))
            #expect(fullStopEvents.allSatisfy { !$0.1 })

            let tempURL3 = FileManager.default.temporaryDirectory
                .appendingPathComponent("rokbot-w61-dict3-\(UUID().uuidString).wav")
            try rawFile.write(to: tempURL3)
            defer { try? FileManager.default.removeItem(at: tempURL3) }
            helper.setDictationTempFileForTesting(tempURL3, isRecording: true)
            let asyncStopData = try #require(await helper.stopDictationRecordingAsync())
            #expect(asyncStopData == rawFile)
            #expect(FileManager.default.fileExists(atPath: tempURL3.path) == false)
        }
    }

    @MainActor
    @Test("P2-6: ChatViewModel.stopDictationAndTranscribe uses off-main base64 encoding and merges transcript")
    func chatViewModelStopDictationAndTranscribeOffMain() async throws {
        try await withExclusiveAudioSessionQueue {
            let events = OSAllocatedUnfairLock<[(String, Bool)]>(initialState: [])
            AudioHelper.onDictationIOEventForTesting = { name, isMain in
                events.withLock { $0.append((name, isMain)) }
            }
            defer { AudioHelper.onDictationIOEventForTesting = nil }

            let transport = Wave61MockTransport { req in
                let path = req.url?.path ?? ""
                if path.contains("connect/login") {
                    return (
                        200,
                        Data(#"{"deviceId":"dev-dict","token":"tok-dict","gatewayUrl":"https://host-a.rokbot-unit-test.invalid","user":{"username":"alice","displayName":"Alice","role":"admin"}}"#.utf8)
                    )
                }
                if path == "/local/audio/transcriptions" {
                    return (200, Data(#"{"text":"hello off main"}"#.utf8))
                }
                return (200, Data("{}".utf8))
            }
            let (session, _, _) = try await makeSession(transport: transport)
            try await session.login(
                hostURLString: "https://host-a.rokbot-unit-test.invalid",
                username: "alice",
                password: "pw",
                preferTailcat: false
            )

            let vm = ChatViewModel(agentId: "bot-1", session: session)
            vm.composerText = "Draft:"
            vm.startDictationStreaming()

            let (rawFile, _) = makeSyntheticWAVWithFLLR(pcmByteCount: 16_000)
            let tempURL = FileManager.default.temporaryDirectory
                .appendingPathComponent("rokbot-w61-vm-dict-\(UUID().uuidString).wav")
            try rawFile.write(to: tempURL)
            defer { try? FileManager.default.removeItem(at: tempURL) }
            vm.audioHelper.setDictationTempFileForTesting(tempURL, isRecording: true)

            let result = await vm.stopDictationAndTranscribe(autoSend: false)
            #expect(result == "hello off main")
            #expect(vm.composerText == "Draft: hello off main")
            #expect(vm.audioHelper.isRecording == false)
            #expect(FileManager.default.fileExists(atPath: tempURL.path) == false)

            let recordedEvents = events.withLock { $0 }
            #expect(recordedEvents.contains(where: { $0.0 == "dictation.stop.read" && $0.1 == false }))
            #expect(recordedEvents.contains(where: { $0.0 == "dictation.stop.base64" && $0.1 == false }))
            #expect(transport.requests.contains(where: { $0.url?.path == "/local/audio/transcriptions" }))

            await session.signOut(revokeOnHost: false)
        }
    }
}
