import AVFoundation
import Foundation
import Testing
@testable import RokBotCore

@Suite("VoiceCallEngine hardware AEC MP3 routing and speakerphone mic gate")
struct VoiceCallAECEchoGuardTests {
    private func makeDummyPCM16Data() -> Data {
        Data([0x01, 0x00, 0x02, 0x00, 0x03, 0x00, 0x04, 0x00])
    }

    @MainActor
    @Test("Speakerphone ON suppresses mic upload during .botSpeaking for sub-barge-in RMS")
    func speakerphoneSuppressesMicDuringBotSpeaking() {
        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        var events: [[String: Any]] = []
        engine.onOutboundEventForTesting = { events.append($0) }
        engine.applyOutputRoute(speaker: true)
        engine.setCallIdentityForTesting(agentId: "bot-1", callId: "call-1", state: .botSpeaking)

        let uploaded = engine.handleCapturedMicAudio(rms: 0.14, pcmData: makeDummyPCM16Data(), nowMs: 1_000)
        #expect(uploaded == false)
        #expect(events.filter { ($0["type"] as? String) == "input_audio_buffer.append" }.isEmpty)
        #expect(engine.state == .botSpeaking)
    }

    @MainActor
    @Test("Speakerphone ON allows barge-in to cancel playback and resume mic upload")
    func speakerphoneAllowsBargeInToResumeMicUpload() {
        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        var events: [[String: Any]] = []
        engine.onOutboundEventForTesting = { events.append($0) }
        engine.applyOutputRoute(speaker: true)
        engine.setCallIdentityForTesting(agentId: "bot-1", callId: "call-1", state: .botSpeaking)

        // First loud frame starts barge-in onset timer (360ms required)
        let first = engine.handleCapturedMicAudio(rms: 0.42, pcmData: makeDummyPCM16Data(), nowMs: 1_000)
        #expect(first == false)
        #expect(engine.state == .botSpeaking)

        // Sustained loud frame triggers .bargeIn -> cancels bot and uploads mic PCM immediately
        let second = engine.handleCapturedMicAudio(rms: 0.45, pcmData: makeDummyPCM16Data(), nowMs: 1_400)
        #expect(second == true)
        #expect(engine.state == .userSpeaking)
        #expect(events.contains { ($0["type"] as? String) == "response.cancel" })
        #expect(events.contains { ($0["type"] as? String) == "input_audio_buffer.append" })
    }

    @MainActor
    @Test("Speakerphone ON suppresses residual mic upload during echo tail and resumes after 250ms")
    func speakerphoneEchoTailGate() {
        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        var events: [[String: Any]] = []
        engine.onOutboundEventForTesting = { events.append($0) }
        engine.applyOutputRoute(speaker: true)
        engine.mp3PlaybackFactoryForTesting = { _ in true }

        let chunk = Data([0x49, 0x44, 0x33, 0x01])
        engine.handleServerJSON(#"{"type":"response.audio.mp3","audio":"\#(chunk.base64EncodedString())"}"#)
        #expect(engine.state == .botSpeaking)

        // Finish playback -> enters .listening and starts echo tail window
        engine.finishCurrentMP3ChunkForTesting()
        #expect(engine.state == .listening)

        let nowMs = Date().timeIntervalSince1970 * 1000
        let insideTail = engine.handleCapturedMicAudio(rms: 0.09, pcmData: makeDummyPCM16Data(), nowMs: nowMs + 50)
        #expect(insideTail == false)

        let afterTail = engine.handleCapturedMicAudio(
            rms: 0.09,
            pcmData: makeDummyPCM16Data(),
            nowMs: nowMs + VoiceCallEngine.speakerphoneEchoTailMs + 50
        )
        #expect(afterTail == true)
        #expect(events.filter { ($0["type"] as? String) == "input_audio_buffer.append" }.count == 1)
    }

    @MainActor
    @Test("Earpiece mode keeps full-duplex mic upload active during .botSpeaking")
    func earpieceAllowsMicDuringBotSpeaking() {
        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        var events: [[String: Any]] = []
        engine.onOutboundEventForTesting = { events.append($0) }
        engine.applyOutputRoute(speaker: false)
        engine.setCallIdentityForTesting(agentId: "bot-1", callId: "call-1", state: .botSpeaking)

        let uploaded = engine.handleCapturedMicAudio(rms: 0.14, pcmData: makeDummyPCM16Data(), nowMs: 1_000)
        #expect(uploaded == true)
        #expect(events.filter { ($0["type"] as? String) == "input_audio_buffer.append" }.count == 1)
    }

    @MainActor
    @Test("MP3 TTS chunks decode into PCM float buffers for AVAudioEngine scheduling and reset on barge-in")
    func mp3ChunksRouteThroughPCMBufferPipeline() {
        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false)!
        engine.mp3DecoderForTesting = { _ in
            guard let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: 480) else { return nil }
            buf.frameLength = 480
            if let ch = buf.floatChannelData?[0] {
                for i in 0..<480 {
                    ch[i] = 0.25
                }
            }
            return buf
        }

        let mp3Chunk = Data([0x49, 0x44, 0x33, 0x09])
        engine.handleServerJSON(#"{"type":"response.audio.mp3","audio":"\#(mp3Chunk.base64EncodedString())"}"#)
        #expect(engine.scheduledMP3PCMBufferCountForTesting == 1)
        #expect(engine.scheduledAudioBytesForTesting == 480 * MemoryLayout<Int16>.size)

        engine.interruptAssistant()
        #expect(engine.pendingMP3QueueCountForTesting == 0)
        #expect(engine.scheduledAudioBytesForTesting == 0)
    }

    @MainActor
    @Test("Speakerphone barge-in flushes buffered pre-roll PCM together with the trigger frame")
    func speakerphoneBargeInFlushesPreRollPCM() {
        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        var events: [[String: Any]] = []
        engine.onOutboundEventForTesting = { events.append($0) }
        engine.applyOutputRoute(speaker: true)
        engine.setCallIdentityForTesting(agentId: "bot-1", callId: "call-1", state: .botSpeaking)

        let frame1 = Data([0x11, 0x00, 0x22, 0x00, 0x33, 0x00, 0x44, 0x00])
        let frame2 = Data([0x55, 0x00, 0x66, 0x00, 0x77, 0x00, 0x88, 0x00])
        #expect(engine.handleCapturedMicAudio(rms: 0.42, pcmData: frame1, nowMs: 1_000) == false)
        #expect(engine.handleCapturedMicAudio(rms: 0.45, pcmData: frame2, nowMs: 1_400) == true)

        let appendEvent = events.first { ($0["type"] as? String) == "input_audio_buffer.append" }
        let b64 = appendEvent?["audio"] as? String ?? ""
        let decoded = Data(base64Encoded: b64) ?? Data()
        #expect(decoded == frame1 + frame2)
        #expect(engine.hasUncommittedSpeech == true)
        #expect(engine.state == .userSpeaking)
    }

    @MainActor
    @Test("Stale in-flight audio/done after interruptAssistant are ignored and keep mic upload active")
    func staleCancelledEventsIgnoredAfterBargeIn() {
        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        var events: [[String: Any]] = []
        engine.onOutboundEventForTesting = { events.append($0) }
        engine.applyOutputRoute(speaker: true)
        engine.mp3PlaybackFactoryForTesting = { _ in true }

        let pcmB64 = Data(repeating: 0x05, count: 16).base64EncodedString()
        let mp3B64 = Data([0x49, 0x44, 0x33, 0x01]).base64EncodedString()

        engine.handleServerJSON(#"{"type":"response.created","response":{"id":"resp-1"}}"#)
        engine.handleServerJSON(#"{"type":"response.output_item.added","item":{"id":"item-1"}}"#)
        engine.handleServerJSON(#"{"type":"response.audio.delta","response_id":"resp-1","item_id":"item-1","delta":"\#(pcmB64)"}"#)
        #expect(engine.state == .botSpeaking)

        // User actively barges in
        #expect(engine.handleCapturedMicAudio(rms: 0.42, pcmData: makeDummyPCM16Data(), nowMs: 1_000) == false)
        #expect(engine.handleCapturedMicAudio(rms: 0.45, pcmData: makeDummyPCM16Data(), nowMs: 1_400) == true)
        #expect(engine.state == .userSpeaking)

        // Stale in-flight events arrive from cancelled response (named + unnamed)
        engine.handleServerJSON(#"{"type":"response.audio.delta","response_id":"resp-1","item_id":"item-1","delta":"\#(pcmB64)"}"#)
        engine.handleServerJSON(#"{"type":"response.audio.mp3","response_id":"resp-1","item_id":"item-1","audio":"\#(mp3B64)"}"#)
        engine.handleServerJSON(#"{"type":"response.audio.delta","delta":"\#(pcmB64)"}"#)
        engine.handleServerJSON(#"{"type":"response.done","response":{"id":"resp-1"}}"#)

        #expect(engine.state == .userSpeaking)
        #expect(engine.activeMP3DataForTesting == nil)
        #expect(!events.contains { ($0["type"] as? String) == "response.playback.done" })

        // Mic continues uploading cleanly
        let uploadedNext = engine.handleCapturedMicAudio(rms: 0.25, pcmData: makeDummyPCM16Data(), nowMs: 1_500)
        #expect(uploadedNext == true)

        // ASR transcript is recorded
        engine.handleServerJSON(#"{"type":"conversation.item.input_audio_transcription.completed","item_id":"u-1","transcript":"停一下"}"#)
        #expect(engine.userTranscript == "停一下")
        #expect(engine.recordedTurns.contains { $0.speaker == "user" && $0.text == "停一下" })
    }

    @MainActor
    @Test("voice.ended waits for MP3 drain, suppresses mic upload, and finishes with agent-ended receipt")
    func voiceEndedWaitsForMP3DrainAndEndsCleanly() async throws {
        let engine = VoiceCallEngine(http: RokBotHTTPClient())
        var events: [[String: Any]] = []
        engine.onOutboundEventForTesting = { events.append($0) }
        engine.mp3PlaybackFactoryForTesting = { _ in true }
        engine.setCallIdentityForTesting(agentId: "bot-1", callId: "call-end-1", state: .listening)

        let mp3B64 = Data([0x49, 0x44, 0x33, 0x01]).base64EncodedString()
        engine.handleServerJSON(#"{"type":"response.created","response":{"id":"resp-bye"}}"#)
        engine.handleServerJSON(#"{"type":"response.audio_transcript.delta","response_id":"resp-bye","item_id":"item-bye","delta":"拜拜"}"#)
        engine.handleServerJSON(#"{"type":"response.audio.mp3","response_id":"resp-bye","item_id":"item-bye","audio":"\#(mp3B64)"}"#)
        engine.handleServerJSON(#"{"type":"response.done","response":{"id":"resp-bye"}}"#)
        engine.handleServerJSON(#"{"type":"voice.ended","callId":"call-end-1","agentId":"bot-1","endedBy":"agent","reason":"caller_said_bye","waitForPlayback":true,"item_id":"item-bye"}"#)

        // While farewell audio is still playing, call stays active and mic upload is suppressed
        #expect(engine.state == .botSpeaking)
        let uploadedDuringDrain = engine.handleCapturedMicAudio(rms: 0.45, pcmData: makeDummyPCM16Data(), nowMs: 2_000)
        #expect(uploadedDuringDrain == false)

        // Finish MP3 playback -> triggers response.playback.done and schedules finalization (~200ms)
        engine.finishCurrentMP3ChunkForTesting()
        #expect(events.contains { ($0["type"] as? String) == "response.playback.done" })

        try await Task.sleep(nanoseconds: 450_000_000)
        #expect(engine.state == .ended)
        #expect(engine.remoteEndEnding == "agent-ended")
        #expect(engine.remoteEndReason == "caller_said_bye")
        #expect(engine.lastCompletedReceipt?.ending == "agent-ended")
    }
}
