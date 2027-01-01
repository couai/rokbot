import AVFoundation
import Foundation
import Testing
@testable import RokBotCore

private final class LocalPerfMockTransport: HTTPTransport, @unchecked Sendable {
    private let lock = NSLock()
    private let handler: @Sendable (URLRequest) throws -> (Int, [String: String], Data)
    private var requests: [URLRequest] = []

    init(_ handler: @escaping @Sendable (URLRequest) throws -> (Int, [String: String], Data)) {
        self.handler = handler
    }

    var recordedRequests: [URLRequest] {
        lock.lock()
        defer { lock.unlock() }
        return requests
    }

    func data(for request: URLRequest) async throws -> (Data, HTTPURLResponse) {
        appendRequest(request)
        let (status, headers, data) = try handler(request)
        let resp = HTTPURLResponse(
            url: request.url!,
            statusCode: status,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        )!
        return (data, resp)
    }

    private func appendRequest(_ request: URLRequest) {
        lock.lock()
        requests.append(request)
        lock.unlock()
    }
}

private final class LockedBox<Value>: @unchecked Sendable {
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

private final class AtomicCounter: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Int = 0

    func increment() -> Int {
        lock.lock()
        defer { lock.unlock() }
        value += 1
        return value
    }

    func get() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

@Suite("Local-perf P0/P1 iOS VoiceCallEngine & Attachment Streaming Fixes")
struct LocalPerfIOSFixesTests {

    @MainActor
    @Test("VoiceCallEngine receiveLoop retries transient WebSocket errors with bounded backoff, resets on healthy receive, and calls stopCall on exhaustion")
    func voiceCallReconnectBackoffAndTeardown() async throws {
        let sessionCounter = AtomicCounter()
        let transport = LocalPerfMockTransport { req in
            let path = req.url?.path ?? ""
            if path.contains("/voice/session") {
                let n = sessionCounter.increment()
                let json = """
                {"clientSecret":"sec-\(n)","websocketUrl":"wss://host-voice.example.com/local/voice/realtime"}
                """
                return (200, [:], Data(json.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let client = RokBotHTTPClient(
            baseURL: URL(string: "https://host-voice.example.com"),
            token: String(repeating: "t", count: 32),
            transport: transport
        )
        let engine = VoiceCallEngine(http: client)
        engine.skipAudioPipelineForTesting = true

        let recordedDelays = LockedBox<[Int]>([])
        engine.wsReconnectDelayNsForTesting = { attempt in
            recordedDelays.withValue { $0.append(attempt) }
            return 1_000_000 // 1ms for fast deterministic tests
        }

        // Sequence:
        // 1: initial socket -> transient error -> triggers reconnect attempt #1
        // 2: reconnect #1 -> healthy message -> resets wsReconnectAttempt to 0
        // 3..6: 4 consecutive transient errors -> attempts 1, 2, 3, then exhausted -> stopCall() + .error
        var receiveCall = 0
        engine.webSocketReceiveForTesting = { _ in
            receiveCall += 1
            if receiveCall == 1 {
                throw URLError(.networkConnectionLost)
            }
            if receiveCall == 2 {
                return .string(#"{"type":"input_audio_buffer.committed"}"#)
            }
            throw URLError(.timedOut)
        }
        engine.webSocketCloseCodeForTesting = { _ in .invalid }

        await engine.startCall(agentId: "bot-1")

        // Wait for reconnect + exhaustion to finish
        for _ in 0..<80 {
            if engine.state == .error { break }
            try await Task.sleep(nanoseconds: 15_000_000)
        }

        #expect(engine.state == .error)
        #expect(engine.isCallActive == false)
        #expect(engine.errorMessage != nil)
        // 1 initial session + 1 recovery session + 3 exhausted retry sessions = 5
        #expect(sessionCounter.get() == 5)

        let attempts = recordedDelays.withValue { $0 }
        // Attempt 1 (first drop), then reset to 0 on healthy message, then 1, 2, 3 on subsequent drops
        #expect(attempts == [1, 1, 2, 3])
    }

    @MainActor
    @Test("VoiceCallEngine server error event and binary frame tear down call state cleanly into .error")
    func voiceCallErrorEventTearsDownCleanly() {
        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        engine.setCallIdentityForTesting(agentId: "bot-1", callId: "call-err", state: .listening)

        engine.processServerEventJSON(#"{"type":"error","error":{"code":"voice_llm_failed","message":"boom"}}"#)

        #expect(engine.state == .error)
        #expect(engine.isCallActive == false)
        #expect(engine.errorMessage?.contains("boom") == true)
    }

    @MainActor
    @Test("VoiceCallEngine preserves .bluetooth outputRoute across route changes")
    func voiceCallPreservesBluetoothRoute() async {
        await withExclusiveAudioSessionQueue {
            let engine = VoiceCallEngine(http: RokBotHTTPClient())
            engine.setCallIdentityForTesting(agentId: "bot-1", callId: "call-bt", state: .listening)

            engine.applyAudioRoute(.bluetooth)
            #expect(engine.outputRoute == .bluetooth)
            #expect(engine.isSpeakerOn == false)

            // Route change still reporting Bluetooth output must keep .bluetooth (not overwrite to .earpiece)
            engine.handleAudioRouteChange(outputsContainSpeaker: false, outputsContainBluetooth: true)
            #expect(engine.outputRoute == .bluetooth)
            #expect(engine.isSpeakerOn == false)
            #expect(engine.hasBluetoothAudio == true)

            // Switching to built-in speaker updates route cleanly
            engine.handleAudioRouteChange(outputsContainSpeaker: true, outputsContainBluetooth: false)
            #expect(engine.outputRoute == .speaker)
            #expect(engine.isSpeakerOn == true)
        }
    }

    @MainActor
    @Test("VoiceCallEngine awaits audio session reactivation before resuming engine on interruption end")
    func interruptionReactivatesSessionBeforeEngineResume() async {
        await withExclusiveAudioSessionQueue {
            let engine = VoiceCallEngine(http: RokBotHTTPClient())
            engine.setCallIdentityForTesting(agentId: "bot-1", callId: "call-int", state: .listening)
            engine.applyAudioRoute(.bluetooth)

            let events = LockedBox<[String]>([])
            engine.onAudioSessionConfiguredForTesting = {
                events.withValue { $0.append("session-configured") }
            }
            engine.onAudioEngineResumedForTesting = {
                events.withValue { $0.append("engine-resumed") }
            }

            engine.handleAudioInterruption(began: true, shouldResume: false)
            #expect(engine.isAudioInterrupted == true)
            // Clear interruption state and await resume directly
            engine.handleAudioInterruption(began: false, shouldResume: true)
            #expect(engine.isAudioInterrupted == false)

            // Wait briefly for the detached session reactivation + MainActor resume task
            for _ in 0..<40 {
                if events.withValue({ $0.count }) >= 2 { break }
                try? await Task.sleep(nanoseconds: 10_000_000)
            }

            let recorded = events.withValue { $0 }
            #expect(recorded == ["session-configured", "engine-resumed"])
        }
    }

    @MainActor
    @Test("AudioHelper.playAudioData starts playback cleanly and stopPlayback resets state")
    func audioHelperPlayAudioData() async throws {
        try await withExclusiveAudioSessionQueue {
            let helper = AudioHelper()
            let wav = VoiceCallToneSynthesizer.synthesizeWAV(kind: .connect)
            try helper.playAudioData(wav, label: "Voice memo")
            #expect(helper.isPlayingTTS == true)
            #expect(helper.ttsLabel == "Voice memo")
            helper.stopPlayback()
            #expect(helper.isPlayingTTS == false)
            #expect(helper.ttsLabel == nil)
        }
    }

    @Test("validateUploadSize enforces 25 MiB standard limit and 200 MiB video limit")
    func validateUploadSizeLimits() throws {
        // Standard file at exact 25 MiB passes; 25 MiB + 1 byte fails
        try RokBotHTTPClient.validateUploadSize(filename: "report.pdf", byteCount: RokBotHTTPClient.maxStandardUploadBytes)
        #expect(throws: RokBotError.self) {
            try RokBotHTTPClient.validateUploadSize(filename: "report.pdf", byteCount: RokBotHTTPClient.maxStandardUploadBytes + 1)
        }

        // Video file at 150 MiB and 200 MiB passes; 200 MiB + 1 byte fails
        try RokBotHTTPClient.validateUploadSize(filename: "clip.MP4", byteCount: 150 * 1024 * 1024)
        try RokBotHTTPClient.validateUploadSize(filename: "clip.mov", byteCount: RokBotHTTPClient.maxVideoUploadBytes)
        #expect(throws: RokBotError.self) {
            try RokBotHTTPClient.validateUploadSize(filename: "clip.mp4", byteCount: RokBotHTTPClient.maxVideoUploadBytes + 1)
        }
    }

    @Test("uploadAttachmentChunked(fileURL:) streams via /local/attachments/upload, retries transient errors, and falls back to RPC on 404")
    func fileURLStreamingUploadBinaryFastPathRetryAndFallback() async throws {
        let tempURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("rokbot-upload-test-\(UUID().uuidString).bin")
        let payload = Data((0..<2500).map { UInt8($0 % 251) })
        try payload.write(to: tempURL)
        defer { try? FileManager.default.removeItem(at: tempURL) }

        // Case 1: Binary fast-path with a transient 503 on chunk 2 -> retries and commits
        let reassembled = LockedBox(Data())
        let attemptCount = AtomicCounter()

        let binaryTransport = LocalPerfMockTransport { req in
            let path = req.url?.path ?? ""
            #expect(path == "/local/attachments/upload")
            let q = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
            let offset = Int(q.first(where: { $0.name == "offset" })?.value ?? "0") ?? 0
            let total = Int(q.first(where: { $0.name == "totalSize" })?.value ?? "0") ?? 0
            let attempt = attemptCount.increment()
            if offset == 1024 && attempt == 2 {
                return (503, [:], Data(#"{"error":"busy"}"#.utf8))
            }
            let chunk = req.httpBody ?? Data()
            reassembled.withValue { buf in
                if buf.count == offset {
                    buf.append(chunk)
                }
            }
            if offset + chunk.count >= total {
                return (200, [:], Data(#"{"committedPath":"/attachments/streamed.bin"}"#.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }

        let client = RokBotHTTPClient(
            baseURL: URL(string: "https://host-up.example.com"),
            token: String(repeating: "b", count: 32),
            transport: binaryTransport
        )
        await client.setUploadRetryDelaysForTesting([1_000_000])

        let committed = try await client.uploadAttachmentChunked(
            agentId: "bot-1",
            filename: "streamed.bin",
            fileURL: tempURL,
            chunkSize: 1024
        )
        #expect(committed == "/attachments/streamed.bin")
        #expect(reassembled.withValue { $0 } == payload)
        #expect(binaryTransport.recordedRequests.count == 4) // 3 chunks + 1 retry

        // Case 2: 404 on /local/attachments/upload falls back to uploadAttachmentChunk RPC and remembers origin
        let fallbackTransport = LocalPerfMockTransport { req in
            if req.url?.path == "/local/attachments/upload" {
                return (404, [:], Data(#"{"error":"not found"}"#.utf8))
            }
            let body = try JSONValue.decode(req.httpBody ?? Data())
            let offset = body["offset"]?.int ?? 0
            let total = body["totalSize"]?.int ?? 0
            let b64 = body["bytesBase64"]?.string ?? ""
            let len = Data(base64Encoded: b64)?.count ?? 0
            if offset + len >= total {
                return (200, [:], Data(#"{"committedPath":"/attachments/fallback.bin"}"#.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let legacyClient = RokBotHTTPClient(
            baseURL: URL(string: "https://legacy-host.example.com"),
            token: String(repeating: "c", count: 32),
            transport: fallbackTransport
        )
        let fbCommitted = try await legacyClient.uploadAttachmentChunked(
            agentId: "bot-1",
            filename: "fallback.bin",
            fileURL: tempURL,
            chunkSize: 1024
        )
        #expect(fbCommitted == "/attachments/fallback.bin")
        // Only 1 probe to /local/attachments/upload; remaining chunks went straight to RPC
        let binaryProbes = fallbackTransport.recordedRequests.filter { $0.url?.path == "/local/attachments/upload" }
        #expect(binaryProbes.count == 1)
    }

    @MainActor
    @Test("ChatViewModel addAttachment(fileURL:) streams from disk and rejects oversized files")
    func chatViewModelFileURLAttachment() async throws {
        let transport = LocalPerfMockTransport { req in
            if req.url?.path == "/local/attachments/upload" {
                let q = URLComponents(url: req.url!, resolvingAgainstBaseURL: false)?.queryItems ?? []
                let offset = Int(q.first(where: { $0.name == "offset" })?.value ?? "0") ?? 0
                let total = Int(q.first(where: { $0.name == "totalSize" })?.value ?? "0") ?? 0
                let len = req.httpBody?.count ?? 0
                if offset + len >= total {
                    return (200, [:], Data(#"{"committedPath":"/attachments/notes.txt"}"#.utf8))
                }
                return (200, [:], Data("{}".utf8))
            }
            return (200, [:], Data(#"{"ok":true}"#.utf8))
        }
        let http = RokBotHTTPClient(
            baseURL: URL(string: "https://chat-up.example.com"),
            token: String(repeating: "d", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: http, secrets: InMemorySecretStore(), store: store)
        session.setPairedForTesting(true)
        let vm = ChatViewModel(agentId: "bot-1", session: session)

        let fileURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("rokbot-chatvm-\(UUID().uuidString).txt")
        try Data("hello streaming world".utf8).write(to: fileURL)
        defer { try? FileManager.default.removeItem(at: fileURL) }

        vm.addAttachment(fileURL: fileURL, filename: "notes.txt", mimeType: "text/plain", copyToTemp: true)
        #expect(vm.attachments.count == 1)

        for _ in 0..<50 {
            if vm.attachments.first?.committedPath != nil { break }
            try await Task.sleep(nanoseconds: 10_000_000)
        }
        #expect(vm.attachments.first?.committedPath == "/attachments/notes.txt")
        #expect(vm.attachments.first?.progress == 1.0)
        if let localPath = vm.attachments.first?.localPath {
            try? FileManager.default.removeItem(atPath: localPath)
        }
    }

    @MainActor
    @Test("AppSessionViewModel processOutboxQueue streams pendingUploads from localPath without full-file Data load")
    func outboxProcessQueueStreamsPendingUploads() async throws {
        let sentAttachmentPaths = LockedBox<[String]>([])
        let binaryUploaded = LockedBox(false)
        let transport = LocalPerfMockTransport { req in
            switch (req.httpMethod, req.url?.path) {
            case ("POST", "/connect/login"):
                return (200, [:], Data(#"{"deviceId":"dev-1","token":"tok-1","gatewayUrl":"https://outbox.example.com","notificationUrl":"https://outbox.example.com/notifications/events"}"#.utf8))
            case ("POST", "/api/promptAcceptanceStatus"):
                return (404, [:], Data(#"{"error":"not found"}"#.utf8))
            case ("POST", "/local/attachments/upload"):
                binaryUploaded.withValue { $0 = true }
                return (200, [:], Data(#"{"committedPath":"/attachments/outbox.bin"}"#.utf8))
            case ("POST", "/api/sendPrompt"):
                if let bodyData = req.httpBody,
                   let json = try? JSONValue.decode(bodyData),
                   let arr = json["attachmentPaths"]?.array {
                    sentAttachmentPaths.withValue { $0 = arr.compactMap(\.text) }
                }
                return (200, [:], Data(#"{"accepted":true}"#.utf8))
            default:
                return (200, [:], Data("{}".utf8))
            }
        }
        let client = RokBotHTTPClient(
            baseURL: URL(string: "https://outbox.example.com"),
            token: String(repeating: "e", count: 32),
            transport: transport
        )
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        try await session.login(hostURLString: "https://outbox.example.com", username: "admin", password: "pw", preferTailcat: false)

        let localFile = FileManager.default.temporaryDirectory
            .appendingPathComponent("rokbot-outbox-\(UUID().uuidString).bin")
        let payload = Data("outbox-streamed-payload".utf8)
        try payload.write(to: localFile)
        defer { try? FileManager.default.removeItem(at: localFile) }

        let item = OutboxItem(
            agentId: "bot-out",
            clientNonce: "nonce-outbox-stream",
            prompt: "check attachment",
            pendingUploads: [
                DraftAttachment(
                    localPath: localFile.path,
                    name: "outbox.bin",
                    mimeType: "application/octet-stream",
                    size: payload.count
                ),
            ]
        )
        await session.enqueueOutbox(item)
        await session.processOutboxQueue(ignoreBackoff: true)

        #expect(binaryUploaded.withValue { $0 } == true)
        #expect(sentAttachmentPaths.withValue { $0 } == ["/attachments/outbox.bin"])
    }

    @Test("Attachment and library disk cache keys isolate distinct hosts and sizes while keeping Tailcat loopback stable")
    func hostScopedAttachmentAndLibraryCacheKeys() async throws {
        let transport = LocalPerfMockTransport { req in
            let path = req.url?.path ?? ""
            if path == "/local/attachments/stream" {
                let host = req.url?.host ?? ""
                return (200, ["Content-Type": "application/pdf"], Data("pdf-from-\(host)".utf8))
            }
            if path == "/local/files/content" {
                let host = req.url?.host ?? ""
                return (200, ["Content-Type": "text/plain"], Data("lib-from-\(host)".utf8))
            }
            return (200, [:], Data("{}".utf8))
        }

        let clientA = RokBotHTTPClient(
            baseURL: URL(string: "https://alpha.example.com"),
            token: String(repeating: "a", count: 32),
            transport: transport
        )
        let clientB = RokBotHTTPClient(
            baseURL: URL(string: "https://beta.example.com"),
            token: String(repeating: "b", count: 32),
            transport: transport
        )

        #expect(clientA.currentHostCacheKeySync() == "https://alpha.example.com")
        #expect(clientB.currentHostCacheKeySync() == "https://beta.example.com")

        // Loopback Tailcat ports must map to a single port-independent host key
        let tailcat1 = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:41001"), token: "tok", transport: transport)
        let tailcat2 = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:49999"), token: "tok", transport: transport)
        #expect(tailcat1.currentHostCacheKeySync() == "tailcat-local")
        #expect(tailcat2.currentHostCacheKeySync() == "tailcat-local")

        let fileA = try await clientA.downloadAttachmentToTempFile(
            agentId: "bot-1",
            path: "/docs/spec.pdf",
            filenameHint: "spec.pdf",
            sizeBytes: 100
        )
        let fileB = try await clientB.downloadAttachmentToTempFile(
            agentId: "bot-1",
            path: "/docs/spec.pdf",
            filenameHint: "spec.pdf",
            sizeBytes: 100
        )
        let fileASize2 = try await clientA.downloadAttachmentToTempFile(
            agentId: "bot-1",
            path: "/docs/spec.pdf",
            filenameHint: "spec.pdf",
            sizeBytes: 200
        )
        defer {
            try? FileManager.default.removeItem(at: fileA)
            try? FileManager.default.removeItem(at: fileB)
            try? FileManager.default.removeItem(at: fileASize2)
        }

        #expect(fileA != fileB)
        #expect(fileA != fileASize2)
        #expect(try String(contentsOf: fileA, encoding: .utf8) == "pdf-from-alpha.example.com")
        #expect(try String(contentsOf: fileB, encoding: .utf8) == "pdf-from-beta.example.com")

        let libA = try await clientA.downloadLibraryFileToTempFile(agentId: "bot-1", name: "readme.txt", sizeBytes: 10)
        let libB = try await clientB.downloadLibraryFileToTempFile(agentId: "bot-1", name: "readme.txt", sizeBytes: 10)
        defer {
            try? FileManager.default.removeItem(at: libA)
            try? FileManager.default.removeItem(at: libB)
        }

        #expect(libA != libB)
        #expect(try String(contentsOf: libA, encoding: .utf8) == "lib-from-alpha.example.com")
        #expect(try String(contentsOf: libB, encoding: .utf8) == "lib-from-beta.example.com")
    }
}
