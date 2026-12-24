import Foundation
import Testing
@testable import RokBotCore

@Suite("Round 5 Desktop & iOS Parity Contracts")
struct ParityRound5Tests {
    @MainActor
    @Test("VoiceCallEngine queues multiple response.audio.mp3 chunks FIFO without overwriting active audio and drains on barge-in")
    func mp3QueueAndOutputAudioTranscript() {
        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        var started: [Data] = []
        engine.mp3PlaybackFactoryForTesting = { data in
            started.append(data)
            return true
        }

        let chunk1 = Data([0x49, 0x44, 0x33, 0x01])
        let chunk2 = Data([0x49, 0x44, 0x33, 0x02])
        let b64_1 = chunk1.base64EncodedString()
        let b64_2 = chunk2.base64EncodedString()

        engine.handleServerJSON(#"{"type":"response.output_audio_transcript.delta","delta":"Hello "}"#)
        engine.handleServerJSON(#"{"type":"response.output_audio_transcript.delta","delta":"world"}"#)
        #expect(engine.botTranscript == "Hello world")

        engine.handleServerJSON(#"{"type":"response.audio.mp3","audio":"\#(b64_1)"}"#)
        engine.handleServerJSON(#"{"type":"response.audio.mp3","audio":"\#(b64_2)"}"#)
        #expect(started == [chunk1])
        #expect(engine.activeMP3DataForTesting == chunk1)
        #expect(engine.pendingMP3QueueCountForTesting == 1)
        #expect(engine.state == .botSpeaking)

        engine.finishCurrentMP3ChunkForTesting()
        #expect(started == [chunk1, chunk2])
        #expect(engine.activeMP3DataForTesting == chunk2)
        #expect(engine.pendingMP3QueueCountForTesting == 0)

        engine.handleServerJSON(#"{"type":"response.output_audio_transcript.done","transcript":"Hello world!"}"#)
        #expect(engine.botTranscript == "Hello world!")
        #expect(engine.recordedTurns.last?.text == "Hello world!")

        // Barge-in clears queued and active MP3 chunks cleanly
        engine.handleServerJSON(#"{"type":"response.audio.mp3","audio":"\#(b64_1)"}"#)
        engine.handleServerJSON(#"{"type":"input_audio_buffer.speech_started"}"#)
        #expect(engine.activeMP3DataForTesting == nil)
        #expect(engine.pendingMP3QueueCountForTesting == 0)
        #expect(engine.state == .userSpeaking)
    }

    @MainActor
    @Test("RokBotHTTPClient supports agentId in readAttachmentImage, issueAudioStreamTicket, notification read POSTs, and transferVoiceCall")
    func httpContractsForRound5() async throws {
        let recorded = Box<[URLRequest]>([])
        let transport = MockTransport { req in
            recorded.mutate { $0.append(req) }
            let path = req.url?.path ?? ""
            if path == "/api/readAttachmentImage" {
                return (200, [:], Data(#"{"dataUrl":"data:image/png;base64,iVBOR"}"#.utf8))
            }
            if path == "/local/audio/ticket" {
                return (200, [:], Data(#"{"ok":true,"ticket":"abc","exp":1999999999000,"streamUrl":"/local/attachments/stream?agentId=bot-a&path=a.mp3&ticket=abc"}"#.utf8))
            }
            if path == "/notifications/read-all" || path.hasSuffix("/read") {
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
            if path == "/local/voice/transfer" {
                return (200, [:], Data(#"{"ok":true,"toAgentId":"bot-b"}"#.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: "secret-tok",
            transport: transport
        )

        let dataUrl = try await client.readAttachmentImage(path: "/tmp/img.png", agentId: "bot-a")
        #expect(dataUrl == "data:image/png;base64,iVBOR")

        let ticketed = try await client.issueAudioStreamTicket(path: "voice.mp3", agentId: "bot-a")
        #expect(ticketed?.url.absoluteString == "http://127.0.0.1:18990/local/attachments/stream?agentId=bot-a&path=a.mp3&ticket=abc")
        #expect(ticketed?.expiresAtMs == 1_999_999_999_000)

        try await client.markNotificationRead(id: "notif/1")
        try await client.markAllNotificationsRead()

        let engine = VoiceCallEngine(http: client)
        engine.setCallIdentityForTesting(agentId: "bot-a", callId: "call-1")
        let transferred = await engine.transferCall(toAgentId: "bot-b", reason: "specialist")
        #expect(transferred == true)
        #expect(engine.activeAgentId == "bot-b")

        let reqs = recorded.get()
        #expect(reqs.contains(where: { $0.url?.path == "/notifications/read-all" && $0.httpMethod == "POST" }))
        #expect(reqs.contains(where: { $0.url?.path == "/local/voice/transfer" && $0.httpMethod == "POST" }))
        if let imgReq = reqs.first(where: { $0.url?.path == "/api/readAttachmentImage" }),
           let body = imgReq.httpBody,
           let obj = try? JSONSerialization.jsonObject(with: body) as? [String: Any] {
            #expect(obj["agentId"] as? String == "bot-a")
            #expect(obj["path"] as? String == "/tmp/img.png")
        } else {
            Issue.record("Missing readAttachmentImage request body")
        }
    }

    @Test("HostNotification decodes read & deepLink and WeatherCardData handles nested temperature objects")
    func notificationAndWeatherDecoding() throws {
        let notifJson = try JSONValue.decode(Data(#"{"id":"n1","type":"reply","agentId":"bot1","title":"Hi","body":"Done","read":false,"deepLink":"rokbot://agent/bot1"}"#.utf8))
        let notif = HostNotification(json: notifJson)
        #expect(notif?.read == false)
        #expect(notif?.deepLink == "rokbot://agent/bot1")

        let nestedWeatherRaw = try JSONValue.decode(Data(#"{"card":"weather","location":"Shanghai","condition":"Light Rain","temperature":{"current":19,"high":22,"low":14,"unit":"C"},"humidity":78,"wind":"12 km/h","forecast":[{"day":"Fri","condition":"Cloudy","high":23,"low":15}]}"#.utf8))
        let weather = WeatherCardData.extract(from: "", raw: nestedWeatherRaw)
        #expect(weather?.location == "Shanghai")
        #expect(weather?.currentTemp == "19")
        #expect(weather?.highTemp == "22")
        #expect(weather?.lowTemp == "14")
        #expect(weather?.unit == "°C")
        #expect(weather?.humidity == "78%")
        #expect(weather?.forecast.count == 1)
    }

    @Test("CanvasLinkExtractor handles case-insensitive Canvas text, canvas:// URLs, and URL extraction")
    func canvasLinkExtraction() {
        let refs = CanvasLinkExtractor.extractRefs(
            from: "Check this Canvas app: canvas://My_Widget.v2 and https://host.local/canvas/app/Board_1",
            raw: .object([:])
        )
        let ids = Set(refs.compactMap(\.canvasId))
        #expect(ids.contains("My_Widget.v2"))
        #expect(ids.contains("Board_1"))
        #expect(CanvasLinkExtractor.extractCanvasId(from: URL(string: "canvas://My_Widget.v2")!) == "My_Widget.v2")
        #expect(CanvasLinkExtractor.extractCanvasId(from: URL(string: "https://host.local/canvas/app/Board_1")!) == "Board_1")
    }

    @MainActor
    @Test("SettingsViewModel setDefaultModelRoute preserves existing effort and fallbacks")
    func modelRoutePreservesEffortAndFallbacks() async throws {
        let savedBody = Box<[String: Any]?>(nil)
        let transport = MockTransport { req in
            let path = req.url?.path ?? ""
            if path == "/local/model", req.httpMethod == "GET" {
                return (200, [:], Data(#"{"canConfigureModel":true,"config":{"defaultRoute":{"profileId":"p1","effort":"high","fallbacks":["p2"]},"profiles":[{"id":"p1","name":"One","model":"m1"},{"id":"p2","name":"Two","model":"m2"}]}}"#.utf8))
            }
            if path == "/local/model", req.httpMethod == "PUT" {
                if let body = req.httpBody, let obj = try? JSONSerialization.jsonObject(with: body) as? [String: Any] {
                    savedBody.set(obj)
                }
                return (200, [:], req.httpBody ?? Data("{}".utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let client = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: "tok", transport: transport)
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(http: client, secrets: InMemorySecretStore(), store: store)
        let vm = SettingsViewModel(session: session)

        try await vm.loadModels()
        try await vm.setDefaultModelRoute(profileId: "p2")

        let route = savedBody.get()?["defaultRoute"] as? [String: Any]
        #expect(route?["profileId"] as? String == "p2")
        #expect(route?["effort"] as? String == "high")
        #expect((route?["fallbacks"] as? [String]) == ["p2"])
    }
}

private final class Box<Value>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Value
    init(_ value: Value) { self.value = value }
    func get() -> Value { lock.lock(); defer { lock.unlock() }; return value }
    func set(_ newValue: Value) { lock.lock(); defer { lock.unlock() }; value = newValue }
    func mutate(_ fn: (inout Value) -> Void) { lock.lock(); defer { lock.unlock() }; fn(&value) }
}
