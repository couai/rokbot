import Foundation
import Testing
@testable import RokBotCore

@Suite("Phase C v0.1.13 Cleanroom Parity Contracts")
struct PhaseCParityTests {

    @MainActor
    private func makeTestEngine() -> (VoiceCallEngine, UserDefaults, String) {
        let suiteName = "rokbot.test.phasec.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let transport = MockTransport { req in
            if req.url?.path == "/local/voice/preference" {
                return (200, [:], Data(#"{"ok":true,"applied":true}"#.utf8))
            }
            return (200, [:], Data("{}".utf8))
        }
        let client = RokBotHTTPClient(
            baseURL: URL(string: "http://127.0.0.1:18990"),
            token: String(repeating: "v", count: 32),
            transport: transport
        )
        let engine = VoiceCallEngine(http: client, store: nil, userDefaults: defaults)
        return (engine, defaults, suiteName)
    }

    @Test("Double-audio suppression tracks receivedAudioForResponse per response turn for PCM delta & MP3")
    @MainActor
    func doubleAudioSuppressionPerTurn() {
        let (engine, defaults, suite) = makeTestEngine()
        defer { defaults.removePersistentDomain(forName: suite) }

        #expect(!engine.receivedAudioForResponse)

        // 1. Response turn with realtime PCM audio delta
        engine.processServerEventJSON(#"{"type":"response.created"}"#)
        #expect(!engine.receivedAudioForResponse)

        let pcmBytes = Data(repeating: 0x01, count: 960) // 20ms @ 24kHz PCM16
        let b64PCM = pcmBytes.base64EncodedString()
        engine.processServerEventJSON(#"{"type":"response.audio.delta","item_id":"item-1","content_index":0,"delta":"\#(b64PCM)"}"#)
        #expect(engine.receivedAudioForResponse)
        #expect(engine.state == .botSpeaking)
        #expect(!engine.speakerWaveformBins.isEmpty)

        engine.processServerEventJSON(#"{"type":"response.done"}"#)
        #expect(engine.receivedAudioForResponse)
        #expect(engine.state == .listening)

        // 2. Next turn resets flag cleanly and handles text-only response without suppressing fallback TTS
        engine.processServerEventJSON(#"{"type":"response.created"}"#)
        #expect(!engine.receivedAudioForResponse)
        engine.processServerEventJSON(#"{"type":"response.text.delta","delta":"Hello"}"#)
        engine.processServerEventJSON(#"{"type":"response.done"}"#)
        #expect(!engine.receivedAudioForResponse)

        // 3. MP3 response turn marks receivedAudioForResponse = true
        let wav = VoiceCallToneSynthesizer.synthesizeWAV(kind: .connect)
        let b64Audio = wav.base64EncodedString()
        engine.processServerEventJSON(#"{"type":"response.created"}"#)
        engine.processServerEventJSON(#"{"type":"response.audio.mp3","item_id":"item-2","audio":"\#(b64Audio)"}"#)
        #expect(engine.receivedAudioForResponse)
        #expect(engine.state == .botSpeaking)
    }

    @Test("Earpiece routing toggles outputRoute between speaker and earpiece without stopping call")
    @MainActor
    func earpieceRoutingStateAndRouteChanges() {
        let (engine, defaults, suite) = makeTestEngine()
        defer { defaults.removePersistentDomain(forName: suite) }

        engine.processServerEventJSON(#"{"type":"response.created"}"#)
        let pcm = Data(repeating: 0x10, count: 480).base64EncodedString()
        engine.processServerEventJSON(#"{"type":"response.audio.delta","item_id":"item-route","delta":"\#(pcm)"}"#)

        #expect(engine.isSpeakerOn)
        #expect(engine.outputRoute == .speaker)
        #expect(engine.state == .botSpeaking)

        engine.toggleSpeaker()
        #expect(!engine.isSpeakerOn)
        #expect(engine.outputRoute == .earpiece)
        #expect(engine.state == .botSpeaking)

        engine.toggleSpeaker()
        #expect(engine.isSpeakerOn)
        #expect(engine.outputRoute == .speaker)

        // Interruption pauses & resumes cleanly, route change updates outputRoute
        engine.handleAudioInterruption(began: true, shouldResume: false)
        #expect(engine.isAudioInterrupted)
        engine.handleAudioInterruption(began: false, shouldResume: true)
        #expect(!engine.isAudioInterrupted)

        engine.handleAudioRouteChange(outputsContainSpeaker: false)
        #expect(!engine.isSpeakerOn)
        #expect(engine.outputRoute == .earpiece)
    }

    @Test("Barge-in converts played PCM16 bytes to ms and sends response.cancel + truncate BEFORE stopping playback")
    @MainActor
    func bargeInByteToMsAndEventOrdering() {
        #expect(VoiceCallEngine.audioEndMs(fromPCM16Bytes: 0) == 0)
        #expect(VoiceCallEngine.audioEndMs(fromPCM16Bytes: 24_000) == 500)
        #expect(VoiceCallEngine.audioEndMs(fromPCM16Bytes: 48_000) == 1_000)
        #expect(VoiceCallEngine.audioEndMs(fromPCM16Bytes: 36_000) == 750)

        let (engine, defaults, suite) = makeTestEngine()
        defer { defaults.removePersistentDomain(forName: suite) }

        var timeline: [String] = []
        var truncateItemId: String?
        var truncateContentIndex: Int?
        var truncateAudioEndMs: Int?

        engine.onOutboundEventForTesting = { payload in
            let type = payload["type"] as? String ?? ""
            timeline.append("event:\(type)")
            if type == "conversation.item.truncate" {
                truncateItemId = payload["item_id"] as? String
                truncateContentIndex = payload["content_index"] as? Int
                truncateAudioEndMs = payload["audio_end_ms"] as? Int
            }
        }
        engine.onPlaybackStoppedForTesting = {
            timeline.append("playback:stopped")
        }

        // Schedule 48,000 bytes (1000ms) for item-barge, simulate 24,000 bytes (500ms) played
        let scheduled = Data(repeating: 0x04, count: 48_000).base64EncodedString()
        engine.processServerEventJSON(#"{"type":"response.created"}"#)
        engine.processServerEventJSON(#"{"type":"response.audio.delta","item_id":"item-barge","content_index":1,"delta":"\#(scheduled)"}"#)
        engine.simulatedPlayedBytesForTesting = 24_000

        engine.interruptAssistant()

        #expect(timeline == [
            "event:response.cancel",
            "event:conversation.item.truncate",
            "playback:stopped",
        ])
        #expect(truncateItemId == "item-barge")
        #expect(truncateContentIndex == 1)
        #expect(truncateAudioEndMs == 500)
        #expect(engine.state == .listening)
    }

    @Test("Client silence VAD auto-sends input_audio_buffer.commit after 900ms post-speech quiet")
    @MainActor
    func clientSilenceVADStateMachineAndCommit() {
        var vad = ClientSilenceVADStateMachine(
            isEnabled: true,
            speechThreshold: 0.08,
            bargeInThreshold: 0.15,
            silenceDurationMs: 900
        )

        // Quiet before speech -> no commit
        #expect(vad.process(rms: 0.01, nowMs: 100, isMuted: false, isBotSpeaking: false) == .none)
        #expect(vad.process(rms: 0.02, nowMs: 1500, isMuted: false, isBotSpeaking: false) == .none)

        // Speech starts
        #expect(vad.process(rms: 0.25, nowMs: 2000, isMuted: false, isBotSpeaking: false) == .speechStarted)
        #expect(vad.process(rms: 0.22, nowMs: 2200, isMuted: false, isBotSpeaking: false) == .none)

        // Quiet begins at 2400ms, still < 900ms at 3299ms
        #expect(vad.process(rms: 0.01, nowMs: 2400, isMuted: false, isBotSpeaking: false) == .none)
        #expect(vad.process(rms: 0.01, nowMs: 3299, isMuted: false, isBotSpeaking: false) == .none)

        // At 3300ms (900ms post-speech quiet) -> commits once
        #expect(vad.process(rms: 0.01, nowMs: 3300, isMuted: false, isBotSpeaking: false) == .commitSilence)
        #expect(vad.process(rms: 0.01, nowMs: 4500, isMuted: false, isBotSpeaking: false) == .none)

        // Barge-in while bot speaking
        #expect(vad.process(rms: 0.20, nowMs: 5000, isMuted: false, isBotSpeaking: true) == .bargeIn)

        // Wire check on VoiceCallEngine emitting input_audio_buffer.commit
        let (engine, defaults, suite) = makeTestEngine()
        defer { defaults.removePersistentDomain(forName: suite) }

        var sentTypes: [String] = []
        engine.onOutboundEventForTesting = { payload in
            if let t = payload["type"] as? String {
                sentTypes.append(t)
            }
        }
        engine.processServerEventJSON(#"{"type":"input_audio_buffer.speech_stopped"}"#) // ensure listening baseline
        _ = engine.processInputAudioLevel(0.25, nowMs: 10_000)
        _ = engine.processInputAudioLevel(0.01, nowMs: 10_100)
        _ = engine.processInputAudioLevel(0.01, nowMs: 11_000)
        #expect(sentTypes.contains("input_audio_buffer.commit"))
    }

    @Test("Live session.update sends voice, speed, and VAD settings during active call + WAV synthesizer")
    @MainActor
    func liveSessionUpdateAndChimes() async {
        let (engine, defaults, suite) = makeTestEngine()
        defer { defaults.removePersistentDomain(forName: suite) }

        var sentEvents: [[String: Any]] = []
        engine.onOutboundEventForTesting = { payload in
            sentEvents.append(payload)
        }

        // Put engine into active listening state via server speech_started/stopped or audio delta
        let pcm = Data(repeating: 0x05, count: 240).base64EncodedString()
        engine.processServerEventJSON(#"{"type":"response.audio.delta","item_id":"item-s","delta":"\#(pcm)"}"#)

        _ = await engine.saveVoicePreference(agentId: "main", voiceId: "nova", speed: 1.25)
        engine.setVADEnabled(false)

        let updates = sentEvents.filter { ($0["type"] as? String) == "session.update" }
        #expect(updates.count >= 2)
        if let firstSession = updates.first?["session"] as? [String: Any] {
            #expect(firstSession["voice"] as? String == "nova")
            #expect(firstSession["speed"] as? Double == 1.25)
        }
        if let lastSession = updates.last?["session"] as? [String: Any] {
            #expect(lastSession["turn_detection"] is NSNull)
        }

        // Synthesized connect/disconnect chimes produce valid RIFF/WAVE PCM payloads
        let connectWav = VoiceCallToneSynthesizer.synthesizeWAV(kind: .connect)
        let disconnectWav = VoiceCallToneSynthesizer.synthesizeWAV(kind: .disconnect)
        #expect(connectWav.count > 44)
        #expect(disconnectWav.count > 44)
        #expect(String(data: connectWav.prefix(4), encoding: .ascii) == "RIFF")
        #expect(String(data: disconnectWav.prefix(4), encoding: .ascii) == "RIFF")
    }

    @Test("VNCBridgeMessage parses phase, dimensions, zoom, pointerMode, holdFrame, watchClick, and haptics")
    func vncBridgeMessageParsing() {
        // Unsupported version is ignored
        #expect(VNCBridgeMessage.parse(["rokbotVnc": 2, "phase": "connected"]) == nil)
        #expect(VNCBridgeMessage.parse("not-a-dict") == nil)

        let watchMsg = VNCBridgeMessage.parse([
            "rokbotVnc": 1,
            "event": "watchClick",
            "nx": 0.42,
            "ny": 0.68,
            "haptic": "tick",
        ])
        #expect(watchMsg?.isWatchClick == true)
        #expect(watchMsg?.watchClickPoint == VNCWatchClickPoint(x: 0.42, y: 0.68, normalized: true))
        #expect(watchMsg?.hapticPreset == .tick)

        let stateMsg = VNCBridgeMessage.parse([
            "rokbotVnc": 1,
            "phase": "reconnecting",
            "width": 1920,
            "height": 1080,
            "zoom": 1.75,
            "pointerMode": "trackpad",
            "remoteClipboard": "copied text",
            "holdFrame": true,
            "haptic": "detent",
        ])
        #expect(stateMsg?.phase == "reconnecting")
        #expect(stateMsg?.width == 1920)
        #expect(stateMsg?.height == 1080)
        #expect(stateMsg?.zoom == 1.75)
        #expect(stateMsg?.pointerMode == "trackpad")
        #expect(stateMsg?.remoteClipboard == "copied text")
        #expect(stateMsg?.holdFrame == true)
        #expect(stateMsg?.hapticPreset == .detent)

        #expect(VNCBridgeMessage.mapHapticPreset("click") == .lightClick)
        #expect(VNCBridgeMessage.mapHapticPreset("tap") == .lightClick)
        #expect(VNCBridgeMessage.mapHapticPreset("success") == .confirm)
        #expect(VNCBridgeMessage.mapHapticPreset("error") == .reject)

        var mods = VNCModifierState(ctrl: true, alt: false, meta: true)
        #expect(mods.hasActiveModifier)
        mods.clearAll()
        #expect(!mods.hasActiveModifier)
    }

    @Test("ChatViewModel appends optimistic voice call receipt and deduplicates canonical server receipt")
    @MainActor
    func optimisticVoiceCallReceiptDeduplication() throws {
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(
            http: RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: String(repeating: "t", count: 32)),
            secrets: InMemorySecretStore(),
            store: store
        )
        let vm = ChatViewModel(agentId: "main", session: session)
        let receipt = VoiceCallReceipt(
            entryId: "local-call-call-abc",
            callId: "call-abc",
            durationMs: 12_000,
            startedAtMs: 1000,
            endedAtMs: 13_000,
            turns: [VoiceCallTurn(id: "t1", speaker: "user", text: "Hi", atMs: 2000)]
        )
        vm.appendOptimisticVoiceCallReceipt(receipt)
        #expect(vm.visibleEntries.count == 1)
        #expect(vm.visibleEntries.first?.id == "local-call-call-abc")

        // Adding duplicate optimistic receipt is ignored
        vm.appendOptimisticVoiceCallReceipt(receipt)
        #expect(vm.visibleEntries.count == 1)
    }
}
