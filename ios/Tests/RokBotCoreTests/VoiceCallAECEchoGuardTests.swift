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
}
