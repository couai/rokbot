import AVFoundation
import Foundation
import os

// MARK: - Voice Call & Audio Engine (API_CONTRACT §8)

public enum VoiceCallState: String, Sendable, Equatable {
    case idle
    case connecting
    case listening
    case userSpeaking
    case botSpeaking
    case ended
    case error
}

public enum VoiceOutputRoute: String, Sendable, Equatable {
    case speaker
    case bluetooth
    case earpiece
}

public enum VoiceCallChimeKind: Sendable, Equatable {
    case connect
    case disconnect
}

/// Pure PCM WAV synthesizer for voice call connect/disconnect chimes (no external asset dependency).
public enum VoiceCallToneSynthesizer {
    public static func synthesizeWAV(kind: VoiceCallChimeKind, sampleRate: Double = 24_000) -> Data {
        let notes: [(freq: Double, durationSec: Double)] = switch kind {
        case .connect:
            [(523.25, 0.095), (659.25, 0.145)]
        case .disconnect:
            [(587.33, 0.090), (440.00, 0.155)]
        }

        var pcmSamples: [Int16] = []
        let totalEstimated = notes.reduce(0) { $0 + Int($1.durationSec * sampleRate) }
        pcmSamples.reserveCapacity(totalEstimated)

        for (freq, dur) in notes {
            let count = max(1, Int(dur * sampleRate))
            let attackCount = max(1, Int(0.012 * sampleRate))
            let releaseCount = max(1, Int(0.035 * sampleRate))
            for i in 0..<count {
                let t = Double(i) / sampleRate
                let raw = sin(2.0 * .pi * freq * t)
                let env: Double
                if i < attackCount {
                    env = Double(i) / Double(attackCount)
                } else if i >= count - releaseCount {
                    env = Double(count - i) / Double(releaseCount)
                } else {
                    env = 1.0
                }
                let scaled = max(-1.0, min(1.0, raw * env * 0.22))
                pcmSamples.append(Int16(scaled * Double(Int16.max)))
            }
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
        appendUInt16(1) // PCM
        appendUInt16(1) // mono
        appendUInt32(UInt32(sampleRate))
        appendUInt32(byteRate)
        appendUInt16(2) // block align
        appendUInt16(16) // bits per sample
        wav.append(contentsOf: "data".utf8)
        appendUInt32(UInt32(dataSize))
        pcmSamples.withUnsafeBytes { raw in
            wav.append(contentsOf: raw)
        }
        return wav
    }
}

/// Client-side silence VAD state machine: tracks speech onset, barge-in, and post-speech silence commit.
public enum VoiceVadPacing: String, CaseIterable, Sendable, Equatable {
    case fast
    case normal
    case long
    case manual

    public var silenceDurationMs: Double? {
        switch self {
        case .fast: return 900
        case .normal: return 1500
        case .long: return 2400
        case .manual: return nil
        }
    }

    public var isAutoCommit: Bool {
        silenceDurationMs != nil
    }
}

public struct ClientSilenceVADStateMachine: Sendable, Equatable {
    public enum Action: Sendable, Equatable {
        case none
        case speechStarted
        case commitSilence
        case bargeIn
    }

    public var isEnabled: Bool
    public var speechThreshold: Float
    public var silenceThreshold: Float
    public var bargeInThreshold: Float
    public var bargeInOnsetMs: Double
    public var silenceDurationMs: Double
    public private(set) var isSpeechActive: Bool = false
    public private(set) var hasSpokenInTurn: Bool = false
    public private(set) var silenceStartMs: Double? = nil
    private var bargeInStartMs: Double? = nil

    private var effectiveSilenceThreshold: Float {
        min(silenceThreshold, speechThreshold * 0.7)
    }

    public init(
        isEnabled: Bool = true,
        speechThreshold: Float = 0.032,
        silenceThreshold: Float = 0.016,
        bargeInThreshold: Float = 0.14,
        silenceDurationMs: Double = 1500,
        bargeInOnsetMs: Double = 0
    ) {
        self.isEnabled = isEnabled
        self.speechThreshold = speechThreshold
        self.silenceThreshold = silenceThreshold
        self.bargeInThreshold = bargeInThreshold
        self.bargeInOnsetMs = bargeInOnsetMs
        self.silenceDurationMs = silenceDurationMs
    }

    public mutating func reset() {
        isSpeechActive = false
        hasSpokenInTurn = false
        silenceStartMs = nil
        bargeInStartMs = nil
    }

    /// Applies a new auto-commit silence window. When the window actually changes,
    /// the pending silence timer restarts from the next quiet frame while keeping
    /// `hasSpokenInTurn` so the in-progress turn still commits after the new window.
    /// Re-writing the same duration must not disturb an already running countdown.
    public mutating func updateSilenceDurationMs(_ durationMs: Double) {
        guard silenceDurationMs != durationMs else { return }
        silenceDurationMs = durationMs
        silenceStartMs = nil
    }

    public mutating func process(rms: Float, nowMs: Double, isMuted: Bool, isBotSpeaking: Bool) -> Action {
        if !isEnabled || isMuted {
            reset()
            return .none
        }

        if isBotSpeaking {
            if rms >= bargeInThreshold {
                if bargeInOnsetMs <= 0 {
                    isSpeechActive = true
                    hasSpokenInTurn = true
                    silenceStartMs = nil
                    bargeInStartMs = nil
                    return .bargeIn
                }
                if let start = bargeInStartMs {
                    if (nowMs - start) >= bargeInOnsetMs {
                        isSpeechActive = true
                        hasSpokenInTurn = true
                        silenceStartMs = nil
                        bargeInStartMs = nil
                        return .bargeIn
                    }
                } else {
                    bargeInStartMs = nowMs
                }
            } else {
                bargeInStartMs = nil
            }
            return .none
        }
        bargeInStartMs = nil

        if rms >= speechThreshold {
            let wasActive = isSpeechActive
            isSpeechActive = true
            hasSpokenInTurn = true
            silenceStartMs = nil
            return wasActive ? .none : .speechStarted
        }

        if hasSpokenInTurn && rms >= effectiveSilenceThreshold {
            // Hysteresis band: gentle tail syllables / breaths keep the current turn alive.
            silenceStartMs = nil
            return .none
        }

        isSpeechActive = false
        guard hasSpokenInTurn else { return .none }

        if silenceStartMs == nil {
            silenceStartMs = nowMs
            return .none
        }

        if let start = silenceStartMs, (nowMs - start) >= silenceDurationMs {
            hasSpokenInTurn = false
            silenceStartMs = nil
            return .commitSilence
        }

        return .none
    }
}

private final class AudioPipelineBox: @unchecked Sendable {
    let engine: AVAudioEngine
    let player: AVAudioPlayerNode?
    let speakerMixer: AVAudioMixerNode?

    init(engine: AVAudioEngine, player: AVAudioPlayerNode?, speakerMixer: AVAudioMixerNode? = nil) {
        self.engine = engine
        self.player = player
        self.speakerMixer = speakerMixer
    }

    func startIfNeeded(onStartOverride: (@Sendable () -> Void)? = nil) throws {
        if !engine.isRunning {
            if let onStartOverride {
                onStartOverride()
            } else {
                try engine.start()
            }
        }
    }

    func stop(deactivateSession: Bool = false) {
        engine.inputNode.removeTap(onBus: 0)
        speakerMixer?.removeTap(onBus: 0)
        player?.stop()
        engine.stop()
#if os(iOS) && !targetEnvironment(simulator)
        if deactivateSession {
            try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
        }
#endif
    }
}

private final class ObserverBag: @unchecked Sendable {
    private var tokens: [NSObjectProtocol] = []

    func add(_ token: NSObjectProtocol) {
        tokens.append(token)
    }

    func clear() {
        for token in tokens {
            NotificationCenter.default.removeObserver(token)
        }
        tokens.removeAll()
    }

    deinit {
        clear()
    }
}

private final class PCMBufferBox: @unchecked Sendable {
    let buffer: AVAudioPCMBuffer

    init(_ buffer: AVAudioPCMBuffer) {
        self.buffer = buffer
    }
}

final class VoiceCallWebSocketSessionDelegate: NSObject, URLSessionTaskDelegate, Sendable {
    let expectedOrigin: URL?

    init(expectedOrigin: URL?) {
        self.expectedOrigin = expectedOrigin
    }

    static func sanitizedRedirectRequest(
        for task: URLSessionTask,
        response: HTTPURLResponse,
        newRequest request: URLRequest,
        expectedOrigin: URL?
    ) -> URLRequest? {
        let fromURL = task.currentRequest?.url ?? response.url ?? task.originalRequest?.url
        guard let fromURL, let toURL = request.url else { return nil }
        guard RokBotHTTPClient.urlsMatchWebSocketOrigin(fromURL, toURL) else {
            return nil
        }
        if let expectedOrigin, !RokBotHTTPClient.urlsMatchWebSocketOrigin(toURL, expectedOrigin) {
            return nil
        }
        guard toURL.path == "/local/voice/realtime" else {
            return nil
        }
        return request
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(
            Self.sanitizedRedirectRequest(
                for: task,
                response: response,
                newRequest: request,
                expectedOrigin: expectedOrigin
            )
        )
    }
}

@MainActor
@Observable
public final class VoiceCallEngine {
    static let speakerphoneEchoTailMs: Double = 250
    nonisolated static let maxMP3QueueBytes: Int = 16 * 1024 * 1024

    public private(set) var state: VoiceCallState = .idle {
        didSet {
            let active = isCallActive
            callActiveLock.withLock { $0 = active }
        }
    }
    public private(set) var isMuted: Bool = false
    public private(set) var isSpeakerOn: Bool = true
    public private(set) var outputRoute: VoiceOutputRoute = .speaker
    public private(set) var hasBluetoothAudio: Bool = false
    public private(set) var rmsHistory: [Float] = Array(repeating: 0, count: 18)
    public private(set) var hasUncommittedSpeech: Bool = false
    public private(set) var selectedLanguage: String = "auto"
    public private(set) var vadEnabled: Bool = true
    public private(set) var vadPacing: VoiceVadPacing = .normal
    public private(set) var isAudioInterrupted: Bool = false
    public private(set) var userTranscript: String = ""
    public private(set) var botTranscript: String = ""
    public private(set) var inputLevel: Float = 0
    public private(set) var outputLevel: Float = 0
    public private(set) var speakerWaveformBins: [Float] = Array(repeating: 0, count: 12)
    public private(set) var errorMessage: String?
    public private(set) var durationSeconds: Int = 0
    public private(set) var voiceOptions: VoiceOptionsResponse = VoiceOptionsResponse()
    public private(set) var selectedVoiceId: String?
    public private(set) var selectedSpeed: Double = 1.0
    public private(set) var activeCallId: String?
    public private(set) var activeAgentId: String?
    public private(set) var callStartedAtMs: Double?
    public private(set) var recordedTurns: [VoiceCallTurn] = []
    public private(set) var receivedAudioForResponse: Bool = false
    public private(set) var responseCompletedNonce: Int = 0
    public private(set) var lastCompletedReceipt: VoiceCallReceipt?
    public private(set) var remoteEndReason: String?
    public private(set) var remoteEndEnding: String?
    public var hasRecordedCurrentBotTranscript: Bool { recordedAssistantTurnForResponse }

    public var isCallActive: Bool {
        state != .idle && state != .ended && state != .error
    }

    public nonisolated var isCallActiveOffMain: Bool {
        callActiveLock.withLock { $0 }
    }

    private nonisolated let callActiveLock = OSAllocatedUnfairLock<Bool>(initialState: false)

    public var isReadyForTurns: Bool {
        state == .listening || state == .userSpeaking || state == .botSpeaking
    }

    private let http: RokBotHTTPClient
    private let store: PersistenceStore?
    private let userDefaults: UserDefaults
    private var hostId: String = ""
    private var webSocket: URLSessionWebSocketTask?
    private nonisolated let webSocketSessionBox = OSAllocatedUnfairLock<(session: URLSession?, origin: URL?)>(initialState: (nil, nil))
    private var receiveTask: Task<Void, Never>?
    private var timerTask: Task<Void, Never>?
    private var simulatorLevelTask: Task<Void, Never>?
    private var pendingRemoteEndEnding: String?
    private var pendingRemoteEndReason: String?
    private var pendingRemoteEndTask: Task<Void, Never>?
    static let maxWSReconnectAttempts = 3
    nonisolated static let audioSessionQueueSpecificKey = DispatchSpecificKey<Void>()
    public nonisolated static let audioSessionQueue: DispatchQueue = {
        let q = DispatchQueue(label: "dev.rokbot.voice.audioSession")
        q.setSpecific(key: audioSessionQueueSpecificKey, value: ())
        return q
    }()
    nonisolated(unsafe) static var onAudioSessionQueueEventForTesting: (@Sendable (String, Bool) -> Void)? = nil
    private var callGeneration: Int = 0
    private var audioRouteRefreshGeneration: UInt64 = 0
    private var activeVoiceId: String?
    private var activeSpeed: Double?
    private var activeIncomingCallId: String?
    private var wsReconnectAttempt: Int = 0
    private var mp3PlaybackGeneration: Int = 0
    private var isDecodingMP3: Bool = false
    private var lastBotPlaybackEndedAtMs: Double = 0
    private var recordedAssistantTurnForResponse: Bool = false
    private var audioEngine: AVAudioEngine?
    private var playerNode: AVAudioPlayerNode?
    private var speakerMixerNode: AVAudioMixerNode?
    private var mp3Queue: [Data] = []
    private var mp3QueueBytes: Int = 0
    private var chimePlayer: AVAudioPlayer?
    private let observerBag = ObserverBag()
    private let playbackFloatFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false)!

    // Per-turn audio item & VAD tracking
    private var vad = ClientSilenceVADStateMachine(
        isEnabled: true,
        speechThreshold: 0.032,
        silenceThreshold: 0.016,
        bargeInThreshold: 0.24,
        silenceDurationMs: 1500,
        bargeInOnsetMs: 360
    )
    private var currentResponseAudioItemId: String?
    private var currentResponseId: String?
    private var currentContentIndex: Int = 0
    private var scheduledAudioBytesForItem: Int = 0
    private var playedSampleFramesBase: AVAudioFramePosition = 0
    private var playbackStartedAt: Date?
    private var pendingPCMBufferCount: Int = 0
    private var playbackEpoch: UInt64 = 0
    private var responseDoneReceivedForItem: Bool = false
    private static let maxSuppressedBargeInPreRollBytes = 28_800 // ~600ms @ 24kHz mono PCM16
    private static let maxCancelledIds = 32
    private var suppressedMicPreRoll: [Data] = []
    private var suppressedMicPreRollBytes: Int = 0
    private var cancelledResponseIds: Set<String> = []
    private var cancelledResponseOrder: [String] = []
    private var cancelledItemIds: Set<String> = []
    private var cancelledItemOrder: [String] = []
    private var awaitingNewResponseAfterBargeIn: Bool = false

    // Test hooks for cleanroom unit tests (internal via @testable import)
    var onOutboundEventForTesting: (([String: Any]) -> Void)?
    var onPlaybackStoppedForTesting: (() -> Void)?
    var simulatedPlayedBytesForTesting: Int?
    var activeMP3DataForTesting: Data?
    var mp3PlaybackFactoryForTesting: ((Data) -> Bool)?
    var mp3DecoderForTesting: ((Data) -> AVAudioPCMBuffer?)?
    var scheduledMP3PCMBufferCountForTesting: Int = 0
    var pendingMP3QueueCountForTesting: Int { mp3Queue.count }
    var mp3QueueBytesForTesting: Int { mp3QueueBytes }
    var maxMP3QueueBytesForTesting: Int?
    var scheduledAudioBytesForTesting: Int { scheduledAudioBytesForItem }
    var wsReconnectAttemptForTesting: Int { wsReconnectAttempt }
    var wsReconnectDelayNsForTesting: (@Sendable (Int) -> UInt64)?
    var webSocketReceiveForTesting: ((URLSessionWebSocketTask) async throws -> URLSessionWebSocketTask.Message)?
    var webSocketCloseCodeForTesting: ((URLSessionWebSocketTask) -> URLSessionWebSocketTask.CloseCode)?
    var webSocketSessionFactoryForTesting: ((URL?) -> URLSession)?
    var activeWebSocketSessionForTesting: URLSession? {
        webSocketSessionBox.withLock { $0.session }
    }
    var onAudioSessionConfiguredForTesting: (@Sendable () -> Void)?
    var onAudioEngineResumedForTesting: (@MainActor () -> Void)?
    var onAudioEngineStartForTesting: (@Sendable () -> Void)?
    nonisolated(unsafe) static var onSpeakerMeterTaskSpawnedForTesting: (@Sendable () -> Void)? = nil
    var skipAudioPipelineForTesting: Bool = false
    var playbackEpochForTesting: UInt64 { playbackEpoch }
    var callGenerationForTesting: Int { callGeneration }
    var pendingPCMBufferCountForTesting: Int { pendingPCMBufferCount }
    var playedSampleFramesBaseForTesting: AVAudioFramePosition { playedSampleFramesBase }
    var lastScheduledPCMCompletionForTesting: (@Sendable () -> Void)?

    func setPlayedSampleFramesBaseForTesting(_ value: AVAudioFramePosition) {
        playedSampleFramesBase = value
    }

    func setAudioEngineForTesting(_ engine: AVAudioEngine?, player: AVAudioPlayerNode? = nil) {
        self.audioEngine = engine
        self.playerNode = player
    }

    public init(http: RokBotHTTPClient, store: PersistenceStore? = nil, userDefaults: UserDefaults = .standard) {
        self.http = http
        self.store = store
        self.userDefaults = userDefaults
    }

    deinit {
        takeWebSocketSession()?.finishTasksAndInvalidate()
    }

    public func configure(hostId: String) {
        self.hostId = hostId
    }

    private func localPrefKey(agentId: String) -> String {
        let prefix = hostId.isEmpty ? "default" : hostId
        return "rokbot.voicePref.\(prefix).\(agentId)"
    }

    public func loadVoiceOptions() async {
        if let opts = try? await http.fetchVoiceOptions() {
            voiceOptions = opts
        }
    }

    public func loadSavedVoicePreference(agentId: String) async -> VoicePreference? {
        if let store, !hostId.isEmpty,
           let saved = await store.loadVoicePreference(hostId: hostId, agentId: agentId) {
            selectedVoiceId = saved.resolvedId
            if let s = saved.speed, (0.5...2.0).contains(s) {
                selectedSpeed = s
            }
            return saved
        }
        if let data = userDefaults.data(forKey: localPrefKey(agentId: agentId)),
           let decoded = try? JSONDecoder().decode(VoicePreference.self, from: data) {
            selectedVoiceId = decoded.resolvedId
            if let s = decoded.speed, (0.5...2.0).contains(s) {
                selectedSpeed = s
            }
            return decoded
        }
        return nil
    }

    @discardableResult
    public func saveVoicePreference(agentId: String, voiceId: String?, speed: Double?) async -> VoicePreferenceResponse? {
        let cleanId = voiceId?.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveId = (cleanId?.isEmpty == false) ? cleanId : nil
        let clampedSpeed = speed.map { min(max($0, voiceOptions.speed.min), voiceOptions.speed.max) }
        selectedVoiceId = effectiveId
        if let clampedSpeed { selectedSpeed = clampedSpeed }

        let pref = VoicePreference(id: effectiveId, voiceId: effectiveId, speed: clampedSpeed ?? selectedSpeed)
        if let data = try? JSONEncoder().encode(pref) {
            userDefaults.set(data, forKey: localPrefKey(agentId: agentId))
        }
        if let store, !hostId.isEmpty {
            try? await store.saveVoicePreference(pref, hostId: hostId, agentId: agentId)
        }
        if isCallActive && (activeAgentId == nil || activeAgentId == agentId) {
            sendSessionUpdate(voiceId: effectiveId, speed: clampedSpeed ?? selectedSpeed, vadEnabled: vadEnabled)
        }
        return try? await http.setVoicePreference(agentId: agentId, voiceId: effectiveId, speed: clampedSpeed ?? selectedSpeed)
    }

    public func setVADEnabled(_ enabled: Bool) {
        if enabled {
            setVADPacing(vadPacing == .manual ? .normal : vadPacing)
        } else {
            setVADPacing(.manual)
        }
    }

    public func setVADPacing(_ pacing: VoiceVadPacing) {
        vadPacing = pacing
        let enabled = pacing.isAutoCommit
        vadEnabled = enabled
        vad.isEnabled = enabled
        if let ms = pacing.silenceDurationMs {
            vad.updateSilenceDurationMs(ms)
        }
        if !enabled {
            vad.reset()
        }
        if isCallActive {
            sendSessionUpdate(voiceId: selectedVoiceId, speed: selectedSpeed, vadEnabled: enabled)
        }
    }

    public func sendSessionUpdate(voiceId: String? = nil, speed: Double? = nil, vadEnabled: Bool? = nil, language: String? = nil) {
        var sessionObj: [String: Any] = [:]
        if let voiceId, !voiceId.isEmpty {
            sessionObj["voice"] = voiceId
        }
        if let speed {
            sessionObj["speed"] = speed
        }
        if let language, !language.isEmpty {
            sessionObj["language"] = language
        }
        if let vadEnabled {
            if vadEnabled {
                sessionObj["turn_detection"] = [
                    "type": "server_vad",
                    "silence_duration_ms": Int(vad.silenceDurationMs),
                ]
            } else {
                sessionObj["turn_detection"] = NSNull()
            }
        }
        guard !sessionObj.isEmpty else { return }
        sendJSONPayload([
            "type": "session.update",
            "session": sessionObj,
        ])
    }

    public func updateLanguage(_ lang: String) {
        let normalized = lang.trimmingCharacters(in: .whitespacesAndNewlines)
        selectedLanguage = normalized.isEmpty ? "auto" : normalized
        if isCallActive {
            sendSessionUpdate(language: selectedLanguage)
        }
    }

    public func commitInputAudio() {
        hasUncommittedSpeech = false
        vad.reset()
        guard isCallActive else { return }
        sendEvent(["type": "input_audio_buffer.commit"])
        sendEvent(["type": "response.create"])
        if state == .userSpeaking {
            state = .listening
        }
    }

    public func startCall(
        agentId: String,
        voiceId: String? = nil,
        speed: Double? = nil,
        preserveTurns: Bool = false,
        incomingCallId: String? = nil
    ) async {
        let existingTurns = preserveTurns ? recordedTurns : []
        stopCall(ending: "restarted", recordReceipt: false, playChimeSound: false)
        callGeneration += 1
        let generation = callGeneration
        state = .connecting
        errorMessage = nil
        userTranscript = ""
        botTranscript = ""
        durationSeconds = preserveTurns ? durationSeconds : 0
        activeAgentId = agentId
        activeCallId = preserveTurns ? (activeCallId ?? "call-\(UUID().uuidString.prefix(12).lowercased())") : "call-\(UUID().uuidString.prefix(12).lowercased())"
        callStartedAtMs = preserveTurns ? (callStartedAtMs ?? Date().timeIntervalSince1970 * 1000) : Date().timeIntervalSince1970 * 1000
        recordedTurns = existingTurns
        recordedAssistantTurnForResponse = false
        receivedAudioForResponse = false
        lastCompletedReceipt = nil
        remoteEndReason = nil
        remoteEndEnding = nil
        pendingRemoteEndEnding = nil
        pendingRemoteEndReason = nil
        isAudioInterrupted = false
        wsReconnectAttempt = 0
        speakerWaveformBins = Array(repeating: 0, count: 12)
        rmsHistory = Array(repeating: 0, count: 18)
        hasUncommittedSpeech = false
        resetAudioTurnTracking()
        currentResponseId = nil
        cancelledResponseIds.removeAll()
        cancelledResponseOrder.removeAll()
        cancelledItemIds.removeAll()
        cancelledItemOrder.removeAll()
        awaitingNewResponseAfterBargeIn = false
        clearSuppressedMicPreRoll()
        vad.reset()
        startAudioSessionObservers()

        let micGranted = await Self.ensureMicrophonePermission()

        var effectiveVoiceId = voiceId
        var effectiveSpeed = speed
        if effectiveVoiceId == nil && effectiveSpeed == nil {
            if let saved = await loadSavedVoicePreference(agentId: agentId) {
                effectiveVoiceId = saved.resolvedId
                effectiveSpeed = saved.speed
            }
        }
        activeVoiceId = effectiveVoiceId
        activeSpeed = effectiveSpeed
        activeIncomingCallId = incomingCallId

        guard generation == callGeneration else { return }

        do {
            let sessionInfo = try await http.createVoiceSession(
                agentId: agentId,
                voiceId: effectiveVoiceId,
                speed: effectiveSpeed,
                incomingCallId: incomingCallId
            )
            guard generation == callGeneration else { return }
            let baseURL = await http.currentBaseURL()
            guard let secret = sessionInfo["clientSecret"]?.text,
                  let wsString = sessionInfo["websocketUrl"]?.text,
                  let wsURL = Self.validatedWebSocketURL(wsString, baseURL: baseURL) else {
                throw RokBotError.invalidResponse("Invalid voice session response")
            }

            var req = URLRequest(url: wsURL)
            req.setValue("xai-client-secret.\(secret)", forHTTPHeaderField: "Sec-WebSocket-Protocol")
            let ws = currentOrCreateWebSocketSession(expectedOrigin: baseURL).webSocketTask(with: req)
            self.webSocket = ws
            ws.resume()
            sendSessionUpdate(voiceId: effectiveVoiceId, speed: effectiveSpeed, vadEnabled: vadEnabled)

            await startAudioPipeline(generation: generation, enableMicCapture: micGranted)
            guard generation == callGeneration else { return }
            state = .listening
            playChime(.connect)

            timerTask = Task { [weak self] in
                while !Task.isCancelled {
                    try? await Task.sleep(nanoseconds: 1_000_000_000)
                    guard !Task.isCancelled else { break }
                    self?.durationSeconds += 1
                }
            }

            receiveTask = Task { [weak self] in
                await self?.receiveLoop(generation: generation)
            }
        } catch {
            guard generation == callGeneration else { return }
            failCall(error.localizedDescription)
        }
    }

    private func failCall(_ message: String, ending: String = "error") {
        _ = stopCall(ending: ending, recordReceipt: false, playChimeSound: false)
        errorMessage = message
        state = .error
    }

    @discardableResult
    public func stopCall(ending: String = "hung-up", recordReceipt: Bool = false, playChimeSound: Bool = true) -> VoiceCallReceipt? {
        let wasActive = isCallActive
        let endedAgentId = activeAgentId
        let endedCallId = activeCallId
        let startedAt = callStartedAtMs
        let capturedTurns = recordedTurns
        let capturedDurationMs = Double(durationSeconds) * 1000

        callGeneration += 1
        timerTask?.cancel()
        timerTask = nil
        simulatorLevelTask?.cancel()
        simulatorLevelTask = nil
        receiveTask?.cancel()
        receiveTask = nil
        pendingRemoteEndTask?.cancel()
        pendingRemoteEndTask = nil
        pendingRemoteEndEnding = nil
        pendingRemoteEndReason = nil
        stopAudioSessionObservers()

        if let ws = webSocket {
            Task {
                try? await ws.send(.string(#"{"type":"session.close"}"#))
                ws.cancel(with: .normalClosure, reason: nil)
            }
        }
        webSocket = nil

        stopMP3Playback()
        if !playChimeSound {
            chimePlayer?.stop()
            chimePlayer = nil
        }
        let deactivateAudioSession = (ending != "restarted")
        if let engine = audioEngine {
            let box = AudioPipelineBox(engine: engine, player: playerNode, speakerMixer: speakerMixerNode)
            audioEngine = nil
            playerNode = nil
            speakerMixerNode = nil
            Self.audioSessionQueue.async {
                box.stop(deactivateSession: deactivateAudioSession)
            }
        } else {
            playerNode?.stop()
            playerNode = nil
            speakerMixerNode = nil
#if os(iOS) && !targetEnvironment(simulator)
            if deactivateAudioSession && wasActive {
                Self.audioSessionQueue.async {
                    try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
                }
            }
#endif
        }
        if ending != "restarted" {
            activeVoiceId = nil
            activeSpeed = nil
            activeIncomingCallId = nil
        }
        wsReconnectAttempt = 0
        inputLevel = 0
        outputLevel = 0
        speakerWaveformBins = Array(repeating: 0, count: 12)
        rmsHistory = Array(repeating: 0, count: 18)
        hasUncommittedSpeech = false
        isAudioInterrupted = false
        lastBotPlaybackEndedAtMs = 0
        currentResponseId = nil
        cancelledResponseIds.removeAll()
        cancelledResponseOrder.removeAll()
        cancelledItemIds.removeAll()
        cancelledItemOrder.removeAll()
        awaitingNewResponseAfterBargeIn = false
        clearSuppressedMicPreRoll()
        vad.reset()
        resetAudioTurnTracking()

        if state != .idle {
            state = .ended
        }
        if playChimeSound && wasActive {
            playChime(.disconnect)
        }

        var completedReceipt: VoiceCallReceipt? = nil
        if wasActive, let endedCallId, let startedAt, (capturedDurationMs > 0 || !capturedTurns.isEmpty || ending != "restarted") {
            let endedAt = Date().timeIntervalSince1970 * 1000
            let effectiveDuration = max(capturedDurationMs, max(0, endedAt - startedAt))
            let receipt = VoiceCallReceipt(
                entryId: "local-call-\(endedCallId)",
                callId: endedCallId,
                durationMs: effectiveDuration,
                startedAtMs: startedAt,
                endedAtMs: endedAt,
                ending: ending,
                summary: nil,
                turns: capturedTurns
            )
            lastCompletedReceipt = receipt
            completedReceipt = receipt

            if recordReceipt, let endedAgentId {
                let client = http
                Task {
                    _ = try? await client.recordVoiceCall(
                        agentId: endedAgentId,
                        callId: endedCallId,
                        startedAtMs: startedAt,
                        endedAtMs: endedAt,
                        durationMs: effectiveDuration,
                        turns: capturedTurns,
                        summary: nil,
                        ending: ending
                    )
                }
            }
        }
        return completedReceipt
    }

    private func finalizePendingRemoteEnd(ending: String, reason: String?) {
        pendingRemoteEndTask?.cancel()
        pendingRemoteEndTask = nil
        pendingRemoteEndEnding = nil
        pendingRemoteEndReason = nil
        guard state != .idle && state != .ended else { return }
        remoteEndEnding = ending
        remoteEndReason = reason
        _ = stopCall(ending: ending, recordReceipt: false, playChimeSound: true)
    }

    public func recordCallReceipt(agentId: String, ending: String? = "hung-up", summary: String? = nil) async -> RecordVoiceCallResponse? {
        let endedAt = Date().timeIntervalSince1970 * 1000
        let startedAt = callStartedAtMs ?? (endedAt - Double(durationSeconds) * 1000)
        let durationMs = max(Double(durationSeconds) * 1000, max(0, endedAt - startedAt))
        return try? await http.recordVoiceCall(
            agentId: agentId,
            callId: activeCallId,
            startedAtMs: startedAt,
            endedAtMs: endedAt,
            durationMs: durationMs,
            turns: recordedTurns,
            summary: summary,
            ending: ending
        )
    }

    public func toggleMute() {
        isMuted.toggle()
        if isMuted {
            inputLevel = 0
            clearSuppressedMicPreRoll()
            vad.reset()
        }
    }

    private nonisolated static func queryHasBluetoothInputOffMain() -> Bool {
        Self.onAudioSessionQueueEventForTesting?("route.queryAvailableInputs", Thread.isMainThread)
#if os(iOS) && !targetEnvironment(simulator)
        let inputs = AVAudioSession.sharedInstance().availableInputs ?? []
        return inputs.contains { port in
            port.portType == .bluetoothHFP || port.portType == .bluetoothLE || port.portType == .bluetoothA2DP
        }
#else
        return false
#endif
    }

    public func refreshAvailableAudioRoutes() {
        audioRouteRefreshGeneration &+= 1
        let refreshGen = audioRouteRefreshGeneration
        let generation = callGeneration
        Self.audioSessionQueue.async { [weak self] in
            let hasBluetooth = Self.queryHasBluetoothInputOffMain()
            Task { @MainActor [weak self] in
                guard let self,
                      self.audioRouteRefreshGeneration == refreshGen,
                      self.callGeneration == generation else { return }
                self.hasBluetoothAudio = hasBluetooth
            }
        }
    }

    public func cycleAudioRoute() {
        refreshAvailableAudioRoutes()
        let next: VoiceOutputRoute
        switch outputRoute {
        case .speaker:
            next = hasBluetoothAudio ? .bluetooth : .earpiece
        case .bluetooth:
            next = .earpiece
        case .earpiece:
            next = .speaker
        }
        applyAudioRoute(next)
    }

    public func applyAudioRoute(_ route: VoiceOutputRoute) {
        outputRoute = route
        isSpeakerOn = (route == .speaker)
        Self.audioSessionQueue.async {
            Self.onAudioSessionQueueEventForTesting?("applyAudioRoute:\(route.rawValue)", Thread.isMainThread)
            try? Self.configureAudioSessionOffMain(route: route)
        }
    }

    public func toggleSpeaker() {
        applyAudioRoute(isSpeakerOn ? .earpiece : .speaker)
    }

    public func applyOutputRoute(speaker: Bool) {
        applyAudioRoute(speaker ? .speaker : .earpiece)
    }

    /// Configures `AVAudioSession` on `audioSessionQueue` for fallback TTS playback using the current call route.
    public func prepareAudioSessionForFallbackTTS() async {
        let route = outputRoute
        await Self.configureAudioSessionForFallbackTTS(route: route)
    }

    /// Runs `work` on `audioSessionQueue` only if no voice call is active on `@MainActor`
    /// or on `audioSessionQueue` when the block executes. Always invokes `onComplete` on `@MainActor` if provided.
    /// Returns `true` when `work` was enqueued (call was inactive at enqueue time).
    @discardableResult
    public func enqueueAudioSessionPreviewIfCallInactive(
        eventName: String,
        work: @escaping @Sendable () -> Void,
        onComplete: (@MainActor @Sendable () -> Void)? = nil
    ) -> Bool {
        guard !isCallActive else {
            onComplete?()
            return false
        }
        Self.audioSessionQueue.async { [weak self] in
            guard let self, !self.isCallActiveOffMain else {
                if let onComplete {
                    Task { @MainActor in
                        onComplete()
                    }
                }
                return
            }
            Self.onAudioSessionQueueEventForTesting?(eventName, Thread.isMainThread)
            work()
            if let onComplete {
                Task { @MainActor in
                    onComplete()
                }
            }
        }
        return true
    }

    public nonisolated static func configureAudioSessionForFallbackTTS(route: VoiceOutputRoute) async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            Self.audioSessionQueue.async {
                Self.onAudioSessionQueueEventForTesting?("fallbackTTS:\(route.rawValue)", Thread.isMainThread)
                try? Self.configureAudioSessionOffMain(route: route)
                continuation.resume()
            }
        }
    }

    /// Configures `AVAudioSession` on `audioSessionQueue` for transcript voice replay playback.
    public nonisolated static func configureReplayAudioSession() async {
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            Self.audioSessionQueue.async {
                Self.onAudioSessionQueueEventForTesting?("replay.activate", Thread.isMainThread)
#if os(iOS) && !targetEnvironment(simulator)
                let avSession = AVAudioSession.sharedInstance()
                try? avSession.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
                try? avSession.setActive(true)
#endif
                continuation.resume()
            }
        }
    }

    /// Deactivates the transcript replay `AVAudioSession` on `audioSessionQueue`
    /// with `.notifyOthersOnDeactivation`.
    public nonisolated static func deactivateReplayAudioSession() {
        Self.audioSessionQueue.async {
            Self.onAudioSessionQueueEventForTesting?("replay.deactivate", Thread.isMainThread)
#if os(iOS) && !targetEnvironment(simulator)
            try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
#endif
        }
    }

    /// Converts scheduled/played 24kHz PCM16 byte count into milliseconds.
    public static func audioEndMs(fromPCM16Bytes bytes: Int, sampleRate: Double = 24_000, channels: Int = 1) -> Int {
        guard bytes > 0, sampleRate > 0, channels > 0 else { return 0 }
        let bytesPerSample = MemoryLayout<Int16>.size * channels
        let samples = Double(bytes) / Double(bytesPerSample)
        return max(0, Int((samples / sampleRate * 1000.0).rounded()))
    }

    public func currentPlayedAudioEndMs() -> Int {
        if let simulated = simulatedPlayedBytesForTesting {
            let simulatedMs = Self.audioEndMs(fromPCM16Bytes: simulated)
            let maxMs = Self.audioEndMs(fromPCM16Bytes: scheduledAudioBytesForItem)
            return maxMs > 0 ? min(simulatedMs, maxMs) : simulatedMs
        }
        if let player = playerNode,
           let nodeTime = player.lastRenderTime,
           (nodeTime.isSampleTimeValid || nodeTime.isHostTimeValid),
           let playerTime = player.playerTime(forNodeTime: nodeTime),
           playerTime.sampleRate > 0 {
            let playedFrames = max(0, playerTime.sampleTime - playedSampleFramesBase)
            let playedMs = max(0, Int((Double(playedFrames) / playerTime.sampleRate * 1000.0).rounded()))
            let maxMs = Self.audioEndMs(fromPCM16Bytes: scheduledAudioBytesForItem)
            return maxMs > 0 ? min(playedMs, maxMs) : playedMs
        }
        if let started = playbackStartedAt {
            let elapsedMs = max(0, Int((Date().timeIntervalSince(started) * 1000.0).rounded()))
            let maxMs = Self.audioEndMs(fromPCM16Bytes: scheduledAudioBytesForItem)
            return maxMs > 0 ? min(elapsedMs, maxMs) : elapsedMs
        }
        return 0
    }

    public func interruptAssistant() {
        // 1. Capture item metadata & real played audio_end_ms BEFORE stopping playback.
        let playedMs = currentPlayedAudioEndMs()
        let respId = currentResponseId
        let itemId = currentResponseAudioItemId
        let contentIndex = currentContentIndex
        recordCancelledResponse(responseId: respId, itemId: itemId)
        awaitingNewResponseAfterBargeIn = true
        commitPendingBotTranscriptIfNeeded()

        // 2. Send response.cancel + conversation.item.truncate BEFORE stopping audio playback.
        sendEvent(["type": "response.cancel"])
        if let itemId, !itemId.isEmpty {
            sendJSONPayload([
                "type": "conversation.item.truncate",
                "item_id": itemId,
                "content_index": contentIndex,
                "audio_end_ms": playedMs,
            ])
        }

        // 3. Stop audio playback and reset playback counters.
        stopPlaybackForBargeIn()
        state = .listening
    }

    private func stopPlaybackForBargeIn() {
        stopMP3Playback()
        playbackEpoch &+= 1
        if let player = playerNode {
            player.stop()
            player.play()
        }
        playedSampleFramesBase = 0
        lastBotPlaybackEndedAtMs = 0
        resetAudioTurnTracking()
        outputLevel = 0
        speakerWaveformBins = Array(repeating: 0, count: 12)
        rmsHistory = Array(repeating: 0, count: 18)
        hasUncommittedSpeech = false
        onPlaybackStoppedForTesting?()
    }

    private func appendSuppressedMicPreRoll(_ pcmData: Data) {
        guard !pcmData.isEmpty else { return }
        suppressedMicPreRoll.append(pcmData)
        suppressedMicPreRollBytes += pcmData.count
        while suppressedMicPreRollBytes > Self.maxSuppressedBargeInPreRollBytes, !suppressedMicPreRoll.isEmpty {
            let removed = suppressedMicPreRoll.removeFirst()
            suppressedMicPreRollBytes -= removed.count
        }
    }

    private func drainSuppressedMicPreRoll() -> Data {
        guard !suppressedMicPreRoll.isEmpty else { return Data() }
        var combined = Data(capacity: suppressedMicPreRollBytes)
        for chunk in suppressedMicPreRoll {
            combined.append(chunk)
        }
        clearSuppressedMicPreRoll()
        return combined
    }

    private func clearSuppressedMicPreRoll() {
        suppressedMicPreRoll.removeAll()
        suppressedMicPreRollBytes = 0
    }

    private func recordCancelledResponse(responseId: String?, itemId: String?) {
        if let respId = responseId?.trimmingCharacters(in: .whitespacesAndNewlines), !respId.isEmpty {
            if cancelledResponseIds.insert(respId).inserted {
                cancelledResponseOrder.append(respId)
                while cancelledResponseOrder.count > Self.maxCancelledIds {
                    let oldest = cancelledResponseOrder.removeFirst()
                    cancelledResponseIds.remove(oldest)
                }
            }
        }
        if let itemId = itemId?.trimmingCharacters(in: .whitespacesAndNewlines), !itemId.isEmpty {
            if cancelledItemIds.insert(itemId).inserted {
                cancelledItemOrder.append(itemId)
                while cancelledItemOrder.count > Self.maxCancelledIds {
                    let oldest = cancelledItemOrder.removeFirst()
                    cancelledItemIds.remove(oldest)
                }
            }
        }
    }

    private func isStaleCancelledEvent(responseId: String?, itemId: String?) -> Bool {
        if let respId = responseId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !respId.isEmpty,
           cancelledResponseIds.contains(respId) {
            return true
        }
        if let itemId = itemId?.trimmingCharacters(in: .whitespacesAndNewlines),
           !itemId.isEmpty,
           cancelledItemIds.contains(itemId) {
            return true
        }
        if awaitingNewResponseAfterBargeIn,
           (responseId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true),
           (itemId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) {
            return true
        }
        return false
    }

    private func resetAudioTurnTracking() {
        playbackEpoch &+= 1
        currentResponseAudioItemId = nil
        currentContentIndex = 0
        scheduledAudioBytesForItem = 0
        playbackStartedAt = nil
        pendingPCMBufferCount = 0
        responseDoneReceivedForItem = false
    }

    private func commitPendingBotTranscriptIfNeeded() {
        guard !recordedAssistantTurnForResponse else { return }
        let clean = botTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !clean.isEmpty else { return }
        recordedAssistantTurnForResponse = true
        if let last = recordedTurns.last,
           last.speaker.lowercased() == "assistant",
           last.text.trimmingCharacters(in: .whitespacesAndNewlines) == clean {
            return
        }
        let nowMs = Date().timeIntervalSince1970 * 1000
        recordedTurns.append(VoiceCallTurn(id: "a-\(recordedTurns.count)", speaker: "assistant", text: clean, atMs: nowMs))
    }

    private func sendPlaybackDoneIfNeeded() {
        if let itemId = currentResponseAudioItemId, !itemId.isEmpty {
            sendJSONPayload([
                "type": "response.playback.done",
                "item_id": itemId,
            ])
        }
    }

    /// Sends a live text turn over the active Realtime Voice WebSocket (`conversation.item.create` + `response.create`)
    /// so messages typed/spoken during the call stream directly into the visible chat conversation.
    public func sendVoiceTextTurn(_ text: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        userTranscript = trimmed
        botTranscript = ""
        let nowMs = Date().timeIntervalSince1970 * 1000
        recordedTurns.append(VoiceCallTurn(id: "u-\(recordedTurns.count)", speaker: "user", text: trimmed, atMs: nowMs))
        let itemPayload: [String: Any] = [
            "type": "conversation.item.create",
            "item": [
                "type": "message",
                "role": "user",
                "content": [
                    [
                        "type": "input_text",
                        "text": trimmed,
                    ]
                ],
            ],
        ]
        sendJSONPayload(itemPayload)
        sendJSONPayload(["type": "response.create"])
    }

    private static let levelThrottleNs: UInt64 = 50_000_000 // <=20Hz
    private static let levelEpsilon: Float = 0.015
    private var lastInputLevelUpdateNs: UInt64 = 0
    private var lastOutputLevelUpdateNs: UInt64 = 0

    private func pushRMSSample(_ value: Float) {
        let clamped = max(0, min(1, value))
        var next = rmsHistory
        if next.count >= 18 {
            next.removeFirst(next.count - 17)
        }
        next.append(clamped)
        rmsHistory = next
    }

    private func setInputLevelThrottled(_ next: Float, force: Bool = false) {
        let clamped = max(0, min(1, next))
        let nowNs = DispatchTime.now().uptimeNanoseconds
        if !force {
            if nowNs &- lastInputLevelUpdateNs < Self.levelThrottleNs { return }
            if abs(clamped - inputLevel) <= Self.levelEpsilon { return }
        } else if clamped == inputLevel {
            return
        }
        lastInputLevelUpdateNs = nowNs
        inputLevel = clamped
        if state != .botSpeaking {
            pushRMSSample(clamped)
        }
    }

    private func setOutputLevelThrottled(_ next: Float, bins: [Float], force: Bool = false) {
        let clamped = max(0, min(1, next))
        let nowNs = DispatchTime.now().uptimeNanoseconds
        if !force {
            if nowNs &- lastOutputLevelUpdateNs < Self.levelThrottleNs { return }
            if abs(clamped - outputLevel) <= Self.levelEpsilon { return }
        } else if clamped == outputLevel && bins == speakerWaveformBins {
            return
        }
        lastOutputLevelUpdateNs = nowNs
        outputLevel = clamped
        speakerWaveformBins = bins
        if state == .botSpeaking || clamped > 0.02 {
            pushRMSSample(clamped)
        }
    }

    /// Testable entry point for feeding mic RMS levels into the client silence VAD state machine.
    @discardableResult
    func processInputAudioLevel(_ rms: Float, nowMs: Double = Date().timeIntervalSince1970 * 1000) -> ClientSilenceVADStateMachine.Action {
        let clampedRms = isMuted ? 0 : rms
        setInputLevelThrottled(clampedRms, force: clampedRms == 0)
        let action = vad.process(
            rms: clampedRms,
            nowMs: nowMs,
            isMuted: isMuted,
            isBotSpeaking: state == .botSpeaking
        )
        switch action {
        case .none:
            break
        case .speechStarted:
            hasUncommittedSpeech = true
            if state == .listening {
                state = .userSpeaking
            }
        case .bargeIn:
            interruptAssistant()
            hasUncommittedSpeech = true
            state = .userSpeaking
        case .commitSilence:
            hasUncommittedSpeech = false
            sendEvent(["type": "input_audio_buffer.commit"])
            if state == .userSpeaking {
                state = .listening
            }
        }
        return action
    }

    func shouldSuppressMicUpload(
        wasBotSpeaking: Bool,
        vadAction: ClientSilenceVADStateMachine.Action,
        nowMs: Double
    ) -> Bool {
        guard isSpeakerOn else { return false }
        if vadAction == .bargeIn {
            return false
        }
        if wasBotSpeaking {
            return true
        }
        if lastBotPlaybackEndedAtMs > 0, (nowMs - lastBotPlaybackEndedAtMs) < Self.speakerphoneEchoTailMs {
            return true
        }
        return false
    }

    @discardableResult
    func handleCapturedMicAudio(
        rms: Float,
        pcmData: Data?,
        nowMs: Double = Date().timeIntervalSince1970 * 1000
    ) -> Bool {
        guard pendingRemoteEndEnding == nil else { return false }
        let wasBotSpeaking = state == .botSpeaking
        let action = processInputAudioLevel(rms, nowMs: nowMs)
        guard !isMuted, let pcmData, !pcmData.isEmpty else { return false }
        if shouldSuppressMicUpload(wasBotSpeaking: wasBotSpeaking, vadAction: action, nowMs: nowMs) {
            if wasBotSpeaking {
                appendSuppressedMicPreRoll(pcmData)
            }
            return false
        }
        let payloadData: Data
        if action == .bargeIn && !suppressedMicPreRoll.isEmpty {
            var combined = drainSuppressedMicPreRoll()
            combined.append(pcmData)
            payloadData = combined
        } else {
            if !wasBotSpeaking && !suppressedMicPreRoll.isEmpty {
                clearSuppressedMicPreRoll()
            }
            payloadData = pcmData
        }
        let b64 = payloadData.base64EncodedString()
        sendEvent(["type": "input_audio_buffer.append", "audio": b64])
        return true
    }

    /// Testable entry point for feeding inbound Realtime JSON events.
    func processServerEventJSON(_ text: String) {
        handleServerJSON(text)
    }

    /// Testable entry point for audio session interruption events.
    func handleAudioInterruption(began: Bool, shouldResume: Bool) {
        if began {
            isAudioInterrupted = true
            playerNode?.pause()
        } else {
            isAudioInterrupted = false
            guard shouldResume, isCallActive else { return }
            let generation = callGeneration
            Task { @MainActor [weak self] in
                await self?.resumeFromAudioInterruptionIfNeeded(generation: generation)
            }
        }
    }

    /// Reactivates `AVAudioSession` off-main before resuming `AVAudioEngine` and `AVAudioPlayerNode`.
    func resumeFromAudioInterruptionIfNeeded(generation: Int? = nil) async {
        let targetGen = generation ?? callGeneration
        guard isCallActive, !isAudioInterrupted, callGeneration == targetGen else { return }
        let route = outputRoute
        let onSessionConfigured = onAudioSessionConfiguredForTesting
        let onEngineStart = onAudioEngineStartForTesting
        let box = audioEngine.map { AudioPipelineBox(engine: $0, player: playerNode, speakerMixer: speakerMixerNode) }
        await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
            Self.audioSessionQueue.async {
                try? Self.configureAudioSessionOffMain(route: route)
                onSessionConfigured?()
                if let box, !box.engine.isRunning {
                    Self.onAudioSessionQueueEventForTesting?("interruption.engineStart", Thread.isMainThread)
                    try? box.startIfNeeded(onStartOverride: onEngineStart)
                }
                continuation.resume()
            }
        }
        guard !Task.isCancelled, callGeneration == targetGen, isCallActive, !isAudioInterrupted else {
            return
        }
        playerNode?.play()
        onAudioEngineResumedForTesting?()
    }

    /// Testable entry point for audio route change events.
    func handleAudioRouteChange(outputsContainSpeaker: Bool, outputsContainBluetooth: Bool = false) {
        if outputsContainBluetooth {
            audioRouteRefreshGeneration &+= 1
            hasBluetoothAudio = true
            outputRoute = .bluetooth
            isSpeakerOn = false
        } else {
            refreshAvailableAudioRoutes()
            isSpeakerOn = outputsContainSpeaker
            outputRoute = outputsContainSpeaker ? .speaker : .earpiece
        }
        guard isCallActive, !isAudioInterrupted, let engine = audioEngine, !engine.isRunning else {
            return
        }
        let targetGen = callGeneration
        let onEngineStart = onAudioEngineStartForTesting
        let box = AudioPipelineBox(engine: engine, player: playerNode, speakerMixer: speakerMixerNode)
        Self.audioSessionQueue.async { [weak self] in
            Self.onAudioSessionQueueEventForTesting?("routeChange.engineStart", Thread.isMainThread)
            try? box.startIfNeeded(onStartOverride: onEngineStart)
            Task { @MainActor [weak self] in
                guard let self,
                      self.callGeneration == targetGen,
                      self.isCallActive,
                      !self.isAudioInterrupted,
                      self.audioEngine === box.engine else {
                    return
                }
                self.playerNode?.play()
                self.onAudioEngineResumedForTesting?()
            }
        }
    }

    // MARK: - Private Audio + WebSocket

    private nonisolated func takeWebSocketSession() -> URLSession? {
        webSocketSessionBox.withLock { state in
            let existing = state.session
            state.session = nil
            state.origin = nil
            return existing
        }
    }

    private func currentOrCreateWebSocketSession(expectedOrigin: URL?) -> URLSession {
        let (reusable, stale): (URLSession?, URLSession?) = webSocketSessionBox.withLock { state in
            guard let existing = state.session else { return (nil, nil) }
            let originMatches: Bool
            switch (state.origin, expectedOrigin) {
            case (nil, nil):
                originMatches = true
            case let (lhs?, rhs?):
                originMatches = RokBotHTTPClient.urlsMatchWebSocketOrigin(lhs, rhs)
            default:
                originMatches = false
            }
            if originMatches {
                return (existing, nil)
            }
            state.session = nil
            state.origin = nil
            return (nil, existing)
        }
        stale?.finishTasksAndInvalidate()
        if let reusable {
            return reusable
        }

        let created: URLSession
        if let factory = webSocketSessionFactoryForTesting {
            created = factory(expectedOrigin)
        } else {
            let cfg = URLSessionConfiguration.default
            cfg.timeoutIntervalForRequest = 30
            cfg.timeoutIntervalForResource = 0
            cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
            cfg.waitsForConnectivity = false
            created = URLSession(
                configuration: cfg,
                delegate: VoiceCallWebSocketSessionDelegate(expectedOrigin: expectedOrigin),
                delegateQueue: nil
            )
        }

        webSocketSessionBox.withLock { state in
            state.session = created
            state.origin = expectedOrigin
        }
        return created
    }

    nonisolated static func validatedWebSocketURL(_ raw: String, baseURL: URL?) -> URL? {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        guard let baseURL,
              let baseScheme = baseURL.scheme?.lowercased(),
              (baseScheme == "http" || baseScheme == "https"),
              let baseHost = baseURL.host?.lowercased(), !baseHost.isEmpty,
              baseURL.user == nil, baseURL.password == nil else {
            return nil
        }
        let expectedWSScheme = (baseScheme == "https") ? "wss" : "ws"

        let candidateURL: URL
        if trimmed.hasPrefix("/") && !trimmed.hasPrefix("//") {
            guard let resolved = URL(string: trimmed, relativeTo: baseURL)?.absoluteURL,
                  var comps = URLComponents(url: resolved, resolvingAgainstBaseURL: false) else {
                return nil
            }
            comps.scheme = expectedWSScheme
            guard let wsURL = comps.url else { return nil }
            candidateURL = wsURL
        } else if let parsed = URL(string: trimmed) {
            guard let rawScheme = parsed.scheme?.lowercased() else { return nil }
            if rawScheme == "http" || rawScheme == "https" {
                guard var comps = URLComponents(url: parsed, resolvingAgainstBaseURL: false) else {
                    return nil
                }
                comps.scheme = (rawScheme == "https") ? "wss" : "ws"
                guard let wsURL = comps.url else { return nil }
                candidateURL = wsURL
            } else {
                candidateURL = parsed
            }
        } else {
            return nil
        }

        guard let wsScheme = candidateURL.scheme?.lowercased(),
              (wsScheme == "ws" || wsScheme == "wss"),
              wsScheme == expectedWSScheme else {
            return nil
        }
        guard RokBotHTTPClient.urlsMatchWebSocketOrigin(candidateURL, baseURL) else {
            return nil
        }
        guard let comps = URLComponents(url: candidateURL, resolvingAgainstBaseURL: false),
              comps.path == "/local/voice/realtime",
              candidateURL.path == "/local/voice/realtime" else {
            return nil
        }
        return candidateURL
    }

    private func resolveWebSocketURL(_ raw: String) async -> URL? {
        let baseURL = await http.currentBaseURL()
        return Self.validatedWebSocketURL(raw, baseURL: baseURL)
    }

    private func playChime(_ kind: VoiceCallChimeKind) {
        let wav = VoiceCallToneSynthesizer.synthesizeWAV(kind: kind)
        guard let player = try? AVAudioPlayer(data: wav) else { return }
        player.volume = 0.65
        player.prepareToPlay()
        chimePlayer = player
        player.play()
    }

    private func startAudioSessionObservers() {
        stopAudioSessionObservers()
#if os(iOS)
        let center = NotificationCenter.default
        let intToken = center.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: nil,
            queue: nil
        ) { [weak self] notification in
            let typeRaw = notification.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt
            let optionsRaw = notification.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            let began = (typeRaw == AVAudioSession.InterruptionType.began.rawValue)
            let shouldResume = AVAudioSession.InterruptionOptions(rawValue: optionsRaw).contains(.shouldResume)
            Task { @MainActor [weak self] in
                self?.handleAudioInterruption(began: began, shouldResume: shouldResume)
            }
        }
        observerBag.add(intToken)

        let routeToken = center.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: nil,
            queue: nil
        ) { [weak self] _ in
            Self.audioSessionQueue.async { [weak self] in
                Self.onAudioSessionQueueEventForTesting?("route.queryCurrentRoute", Thread.isMainThread)
                let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
                let hasSpeaker = outputs.contains { $0.portType == .builtInSpeaker }
                let hasBluetooth = outputs.contains {
                    $0.portType == .bluetoothHFP || $0.portType == .bluetoothA2DP || $0.portType == .bluetoothLE
                }
                Task { @MainActor [weak self] in
                    self?.handleAudioRouteChange(
                        outputsContainSpeaker: hasSpeaker,
                        outputsContainBluetooth: hasBluetooth
                    )
                }
            }
        }
        observerBag.add(routeToken)
#endif
    }

    private func stopAudioSessionObservers() {
        observerBag.clear()
    }

    private nonisolated static func ensureMicrophonePermission() async -> Bool {
#if os(iOS) && !targetEnvironment(simulator)
        if #available(iOS 17.0, *) {
            switch AVAudioApplication.shared.recordPermission {
            case .granted:
                return true
            case .denied:
                return false
            case .undetermined:
                return await AVAudioApplication.requestRecordPermission()
            @unknown default:
                return false
            }
        } else {
            return await withCheckedContinuation { continuation in
                AVAudioSession.sharedInstance().requestRecordPermission { granted in
                    continuation.resume(returning: granted)
                }
            }
        }
#else
        return false
#endif
    }

    private nonisolated static func configureAudioSessionOffMain(speaker: Bool) throws {
        try configureAudioSessionOffMain(route: speaker ? .speaker : .earpiece)
    }

    private nonisolated static func configureAudioSessionOffMain(route: VoiceOutputRoute) throws {
#if os(iOS) && !targetEnvironment(simulator)
        let session = AVAudioSession.sharedInstance()
#if compiler(>=6.2)
        let bluetoothHfpOption: AVAudioSession.CategoryOptions = .allowBluetoothHFP
#else
        let bluetoothHfpOption: AVAudioSession.CategoryOptions = .allowBluetooth
#endif
        var options: AVAudioSession.CategoryOptions = [bluetoothHfpOption, .allowBluetoothA2DP]
        if route == .speaker { options.insert(.defaultToSpeaker) }
        try session.setCategory(.playAndRecord, mode: .voiceChat, options: options)
        try? session.setPreferredSampleRate(24_000)
        try session.setActive(true)
        if route == .bluetooth {
            if let bt = (session.availableInputs ?? []).first(where: {
                $0.portType == .bluetoothHFP || $0.portType == .bluetoothLE || $0.portType == .bluetoothA2DP
            }) {
                try? session.setPreferredInput(bt)
            }
            try? session.overrideOutputAudioPort(.none)
        } else {
            try? session.setPreferredInput(nil)
            try? session.overrideOutputAudioPort(route == .speaker ? .speaker : .none)
        }
#endif
    }

    nonisolated static func makeSpeakerMeterGate() -> OSAllocatedUnfairLock<Bool> {
        OSAllocatedUnfairLock<Bool>(initialState: false)
    }

    nonisolated static func shouldDispatchSpeakerMeterUpdate(
        rms: Float,
        gate: OSAllocatedUnfairLock<Bool>
    ) -> Bool {
        gate.withLock { wasActive in
            if rms > 0.01 {
                wasActive = true
                return true
            }
            if wasActive {
                wasActive = false
                return true
            }
            return false
        }
    }

    nonisolated static func makeSpeakerRMSHandler(
        engine: VoiceCallEngine,
        generation: Int
    ) -> @Sendable (Float, [Float]) -> Void {
        let gate = makeSpeakerMeterGate()
        return { [weak engine] rms, bins in
            guard let engine else { return }
            guard Self.shouldDispatchSpeakerMeterUpdate(rms: rms, gate: gate) else { return }
            Self.onSpeakerMeterTaskSpawnedForTesting?()
            Task { @MainActor in
                guard engine.callGeneration == generation else { return }
                if rms > 0.01 {
                    engine.setOutputLevelThrottled(rms, bins: bins)
                } else if engine.outputLevel > 0 || engine.state == .botSpeaking {
                    engine.setOutputLevelThrottled(0, bins: Array(repeating: 0, count: bins.count), force: true)
                }
            }
        }
    }

    private func startAudioPipeline(generation: Int, enableMicCapture: Bool = true) async {
        if skipAudioPipelineForTesting { return }
#if targetEnvironment(simulator)
        // iOS Simulator CoreAudio HAL hangs/SIGABRTs on AURemoteIO/AVAudioEngine initialization.
        // Keep the realtime WebSocket active and gently animate mic input levels when unmuted.
        simulatorLevelTask?.cancel()
        simulatorLevelTask = Task { [weak self] in
            var phase: Double = 0
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 120_000_000)
                guard !Task.isCancelled, let self, self.callGeneration == generation else { break }
                if self.isMuted || self.state == .botSpeaking || self.state == .ended || self.state == .idle {
                    self.setInputLevelThrottled(0, force: true)
                } else {
                    phase += 0.45
                    let pulse = 0.14 + 0.16 * abs(sin(phase)) + 0.06 * abs(sin(phase * 2.3))
                    self.setInputLevelThrottled(Float(pulse))
                }
            }
        }
#else
        let route = outputRoute
        let onInputBuffer: @Sendable (Float, Data?) -> Void = { [weak self] rms, pcmData in
            guard let engine = self else { return }
            Task { @MainActor in
                guard engine.callGeneration == generation else { return }
                engine.handleCapturedMicAudio(rms: rms, pcmData: pcmData)
            }
        }
        let onSpeakerRMS = Self.makeSpeakerRMSHandler(engine: self, generation: generation)
        let pipeline = await withCheckedContinuation { (continuation: CheckedContinuation<AudioPipelineBox?, Never>) in
            Self.audioSessionQueue.async {
                let box: AudioPipelineBox?
                do {
                    try Self.configureAudioSessionOffMain(route: route)
                    box = try Self.buildAndStartAudioPipeline(
                        enableMicCapture: enableMicCapture,
                        onInputBuffer: onInputBuffer,
                        onSpeakerRMS: onSpeakerRMS
                    )
                } catch {
                    // Retry playback-only graph if voice-chat mic input setup fails on device.
                    box = try? Self.buildAndStartAudioPipeline(
                        enableMicCapture: false,
                        onInputBuffer: onInputBuffer,
                        onSpeakerRMS: onSpeakerRMS
                    )
                }
                continuation.resume(returning: box)
            }
        }

        guard let pipeline else { return }
        guard generation == callGeneration else {
            Task.detached(priority: .utility) {
                pipeline.stop()
            }
            return
        }
        self.audioEngine = pipeline.engine
        self.playerNode = pipeline.player
        self.speakerMixerNode = pipeline.speakerMixer
#endif
    }

    private nonisolated static func buildAndStartAudioPipeline(
        enableMicCapture: Bool = true,
        onInputBuffer: @escaping @Sendable (Float, Data?) -> Void,
        onSpeakerRMS: @escaping @Sendable (Float, [Float]) -> Void
    ) throws -> AudioPipelineBox {
        let pcmFormat = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: 24_000, channels: 1, interleaved: true)!
        let playbackFloatFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24_000, channels: 1, interleaved: false)!

        let engine = AVAudioEngine()
        let player = AVAudioPlayerNode()
        let speakerMixer = AVAudioMixerNode()
        engine.attach(player)
        engine.attach(speakerMixer)
        engine.connect(player, to: speakerMixer, format: playbackFloatFormat)
        // Pass nil so CoreAudio automatically adapts 24kHz float mixer output to hardware rate (e.g. 48kHz).
        engine.connect(speakerMixer, to: engine.mainMixerNode, format: nil)

        let speakerTapGate = OSAllocatedUnfairLock<Bool>(initialState: false)
        speakerMixer.installTap(onBus: 0, bufferSize: 1024, format: nil) { buffer, _ in
            let (rms, bins) = Self.floatBufferWaveform(buffer: buffer, binCount: 12)
            guard Self.shouldDispatchSpeakerMeterUpdate(rms: rms, gate: speakerTapGate) else { return }
            onSpeakerRMS(rms, bins)
        }

        if enableMicCapture {
            let inputNode = engine.inputNode
#if os(iOS) && !targetEnvironment(simulator)
            try? inputNode.setVoiceProcessingEnabled(true)
#endif
            let hwFormat = inputNode.outputFormat(forBus: 0)
            if hwFormat.sampleRate > 0 && hwFormat.channelCount > 0 {
                let converter = AVAudioConverter(from: hwFormat, to: pcmFormat)
                inputNode.installTap(onBus: 0, bufferSize: 2400, format: hwFormat) { buffer, _ in
                    let rms = Self.rmsLevel(buffer: buffer)
                    let pcmData = Self.convertToPCM16(buffer: buffer, converter: converter, targetFormat: pcmFormat)
                    onInputBuffer(rms, pcmData)
                }
            }
        }

        engine.prepare()
        try engine.start()
        player.play()
        return AudioPipelineBox(engine: engine, player: player, speakerMixer: speakerMixer)
    }

    private func isTransientWebSocketError(_ error: Error, closeCode: URLSessionWebSocketTask.CloseCode) -> Bool {
        if state == .ended || state == .idle || pendingRemoteEndEnding != nil {
            return false
        }
        switch closeCode {
        case .normalClosure, .protocolError, .unsupportedData, .invalidFramePayloadData, .policyViolation, .messageTooBig, .mandatoryExtensionMissing:
            return false
        case .goingAway, .noStatusReceived, .abnormalClosure, .internalServerError, .tlsHandshakeFailure:
            return true
        case .invalid:
            if let urlErr = error as? URLError {
                switch urlErr.code {
                case .cancelled, .userAuthenticationRequired, .badURL, .unsupportedURL:
                    return false
                default:
                    return true
                }
            }
            return true
        @unknown default:
            return true
        }
    }

    private func attemptWebSocketReconnect(generation: Int) async -> Bool {
        guard let agentId = activeAgentId else { return false }
        while wsReconnectAttempt < Self.maxWSReconnectAttempts {
            guard !Task.isCancelled, callGeneration == generation, state != .ended, state != .idle else {
                return false
            }
            wsReconnectAttempt += 1
            let attempt = wsReconnectAttempt
            let delayNs = wsReconnectDelayNsForTesting?(attempt)
                ?? UInt64(min(8.0, 0.5 * pow(2.0, Double(attempt - 1))) * 1_000_000_000)

            if let oldWS = webSocket {
                oldWS.cancel(with: .goingAway, reason: nil)
                webSocket = nil
            }

            if delayNs > 0 {
                try? await Task.sleep(nanoseconds: delayNs)
            }
            guard !Task.isCancelled, callGeneration == generation, state != .ended, state != .idle else {
                return false
            }

            do {
                let sessionInfo = try await http.createVoiceSession(
                    agentId: agentId,
                    voiceId: activeVoiceId,
                    speed: activeSpeed,
                    incomingCallId: activeIncomingCallId
                )
                guard !Task.isCancelled, callGeneration == generation, state != .ended, state != .idle else {
                    return false
                }
                let baseURL = await http.currentBaseURL()
                guard let secret = sessionInfo["clientSecret"]?.text,
                      let wsString = sessionInfo["websocketUrl"]?.text,
                      let wsURL = Self.validatedWebSocketURL(wsString, baseURL: baseURL) else {
                    continue
                }
                var req = URLRequest(url: wsURL)
                req.setValue("xai-client-secret.\(secret)", forHTTPHeaderField: "Sec-WebSocket-Protocol")
                let newWS = currentOrCreateWebSocketSession(expectedOrigin: baseURL).webSocketTask(with: req)
                self.webSocket = newWS
                commitPendingBotTranscriptIfNeeded()
                currentResponseId = nil
                awaitingNewResponseAfterBargeIn = false
                recordedAssistantTurnForResponse = false
                receivedAudioForResponse = false
                resetAudioTurnTracking()
                if state == .botSpeaking {
                    state = .listening
                }
                newWS.resume()
                sendSessionUpdate(
                    voiceId: activeVoiceId,
                    speed: activeSpeed,
                    vadEnabled: vadEnabled,
                    language: selectedLanguage == "auto" ? nil : selectedLanguage
                )
                return true
            } catch {
                if error is CancellationError { return false }
            }
        }
        return false
    }

    private func receiveLoop(generation: Int) async {
        while !Task.isCancelled && callGeneration == generation {
            guard let ws = webSocket else { return }
            do {
                let message: URLSessionWebSocketTask.Message
                if let override = webSocketReceiveForTesting {
                    message = try await override(ws)
                } else {
                    message = try await ws.receive()
                }
                guard !Task.isCancelled, callGeneration == generation else { return }
                wsReconnectAttempt = 0
                switch message {
                case .string(let text):
                    handleServerJSON(text)
                    if state == .error || state == .ended || state == .idle {
                        return
                    }
                case .data:
                    failCall(L10n.t("收到非法的二进制音频帧", "Received invalid binary frame"))
                    return
                @unknown default:
                    break
                }
            } catch {
                guard !Task.isCancelled, callGeneration == generation, state != .ended, state != .idle else {
                    return
                }
                if let ending = pendingRemoteEndEnding {
                    let audioStillPlaying = !mp3Queue.isEmpty || isDecodingMP3 || activeMP3DataForTesting != nil || pendingPCMBufferCount > 0
                    if !audioStillPlaying {
                        finalizePendingRemoteEnd(ending: ending, reason: pendingRemoteEndReason)
                    }
                    return
                }
                let closeCode = webSocketCloseCodeForTesting?(ws) ?? ws.closeCode
                if closeCode == .normalClosure {
                    let audioStillPlaying = !mp3Queue.isEmpty || isDecodingMP3 || activeMP3DataForTesting != nil || pendingPCMBufferCount > 0 || state == .botSpeaking
                    if audioStillPlaying {
                        pendingRemoteEndEnding = "remote-closed"
                        pendingRemoteEndReason = nil
                        schedulePendingRemoteEnd(
                            delayNs: 15_000_000_000,
                            generation: generation,
                            ending: "remote-closed",
                            reason: nil
                        )
                        return
                    }
                    finalizePendingRemoteEnd(ending: "remote-closed", reason: nil)
                    return
                }
                if isTransientWebSocketError(error, closeCode: closeCode),
                   await attemptWebSocketReconnect(generation: generation) {
                    continue
                }
                failCall(error.localizedDescription)
                return
            }
        }
    }

    func setCallIdentityForTesting(agentId: String, callId: String, state: VoiceCallState = .listening) {
        self.activeAgentId = agentId
        self.activeCallId = callId
        if self.callStartedAtMs == nil {
            self.callStartedAtMs = Date().timeIntervalSince1970 * 1000
        }
        self.state = state
    }

    func handleServerJSON(_ text: String) {
        guard let data = text.data(using: .utf8), let json = try? JSONValue.decode(data) else { return }
        let type = json["type"]?.string ?? ""
        switch type {
        case "input_audio_buffer.speech_started":
            hasUncommittedSpeech = true
            if state == .botSpeaking {
                interruptAssistant()
            }
            if !suppressedMicPreRoll.isEmpty {
                let preRoll = drainSuppressedMicPreRoll()
                if !preRoll.isEmpty {
                    sendEvent(["type": "input_audio_buffer.append", "audio": preRoll.base64EncodedString()])
                }
            }
            userTranscript = ""
            state = .userSpeaking
        case "input_audio_buffer.speech_stopped":
            vad.reset()
            hasUncommittedSpeech = false
            if state == .userSpeaking {
                state = .listening
            }
        case "input_audio_buffer.committed":
            hasUncommittedSpeech = false
        case "voice.transferred":
            let note = json["message"]?.text ?? json["summary"]?.text ?? json["reason"]?.text
            if let note, !note.isEmpty {
                let nowMs = Date().timeIntervalSince1970 * 1000
                recordedTurns.append(VoiceCallTurn(id: "sys-\(recordedTurns.count)", speaker: "assistant", text: note, atMs: nowMs))
            }
        case "voice.ended":
            let endedBy = json["endedBy"]?.text ?? "agent"
            let ending = endedBy == "agent" ? "agent-ended" : "remote-closed"
            let reason = json["reason"]?.text
            let waitForPlayback = json["waitForPlayback"]?.bool ?? true
            let estimatedAudioMs = json["estimatedAudioMs"]?.double ?? 0
            commitPendingBotTranscriptIfNeeded()
            pendingRemoteEndEnding = ending
            pendingRemoteEndReason = reason
            pendingRemoteEndTask?.cancel()
            let audioStillPlaying = !mp3Queue.isEmpty || isDecodingMP3 || activeMP3DataForTesting != nil || pendingPCMBufferCount > 0 || state == .botSpeaking
            let safetyWaitMs = max(15_000.0, min(60_000.0, estimatedAudioMs * 1.5 + 5_000.0))
            let delayNs: UInt64 = (waitForPlayback && audioStillPlaying) ? UInt64(safetyWaitMs * 1_000_000) : 350_000_000
            schedulePendingRemoteEnd(
                delayNs: delayNs,
                generation: callGeneration,
                ending: ending,
                reason: reason
            )
        case "conversation.item.input_audio_transcription.delta":
            if let delta = json["delta"]?.string, !delta.isEmpty {
                userTranscript += delta
            }
        case "conversation.item.input_audio_transcription.completed":
            if let t = json["transcript"]?.text {
                userTranscript = t
                let nowMs = Date().timeIntervalSince1970 * 1000
                recordedTurns.append(VoiceCallTurn(id: "u-\(recordedTurns.count)", speaker: "user", text: t, atMs: nowMs))
            }
        case "response.created":
            commitPendingBotTranscriptIfNeeded()
            botTranscript = ""
            receivedAudioForResponse = false
            recordedAssistantTurnForResponse = false
            resetAudioTurnTracking()
            currentResponseId = json["response"]?["id"]?.text ?? json["response_id"]?.text
            awaitingNewResponseAfterBargeIn = false
        case "response.output_item.added":
            let respId = json["response"]?["id"]?.text ?? json["response_id"]?.text
            let itemId = json["item"]?["id"]?.text ?? json["item_id"]?.text ?? json["itemId"]?.text
            if isStaleCancelledEvent(responseId: respId, itemId: itemId) { break }
            if let itemId {
                currentResponseAudioItemId = itemId
            }
        case "response.content_part.added":
            let respId = json["response"]?["id"]?.text ?? json["response_id"]?.text
            let itemId = json["item"]?["id"]?.text ?? json["item_id"]?.text ?? json["itemId"]?.text
            if isStaleCancelledEvent(responseId: respId, itemId: itemId) { break }
            if let itemId {
                currentResponseAudioItemId = itemId
            }
            if let idx = json["content_index"]?.int {
                currentContentIndex = idx
            }
        case "response.audio_transcript.delta", "response.output_audio_transcript.delta", "response.text.delta":
            let respId = json["response"]?["id"]?.text ?? json["response_id"]?.text
            let itemId = json["item"]?["id"]?.text ?? json["item_id"]?.text ?? json["itemId"]?.text
            if isStaleCancelledEvent(responseId: respId, itemId: itemId) { break }
            if let itemId, currentResponseAudioItemId == nil {
                currentResponseAudioItemId = itemId
            }
            if let delta = json["delta"]?.string {
                botTranscript += delta
            }
        case "response.audio_transcript.done", "response.output_audio_transcript.done", "response.text.done":
            let respId = json["response"]?["id"]?.text ?? json["response_id"]?.text
            let itemId = json["item"]?["id"]?.text ?? json["item_id"]?.text ?? json["itemId"]?.text
            if isStaleCancelledEvent(responseId: respId, itemId: itemId) { break }
            if let t = json["transcript"]?.text ?? json["text"]?.text, !t.isEmpty {
                botTranscript = t
            }
            commitPendingBotTranscriptIfNeeded()
        case "response.audio.delta", "response.output_audio.delta":
            let respId = json["response"]?["id"]?.text ?? json["response_id"]?.text
            let itemId = json["item"]?["id"]?.text ?? json["item_id"]?.text ?? json["itemId"]?.text
            if isStaleCancelledEvent(responseId: respId, itemId: itemId) { break }
            if let itemId {
                currentResponseAudioItemId = itemId
            }
            if let idx = json["content_index"]?.int {
                currentContentIndex = idx
            }
            if let b64 = json["delta"]?.string ?? json["audio"]?.string,
               let pcm = Data(base64Encoded: b64),
               !pcm.isEmpty {
                receivedAudioForResponse = true
                state = .botSpeaking
                enqueuePCM16Playback(pcm)
            }
        case "response.audio.mp3":
            let respId = json["response"]?["id"]?.text ?? json["response_id"]?.text
            let itemId = json["item"]?["id"]?.text ?? json["item_id"]?.text ?? json["itemId"]?.text
            if isStaleCancelledEvent(responseId: respId, itemId: itemId) { break }
            if let itemId {
                currentResponseAudioItemId = itemId
            }
            if let b64 = json["audio"]?.string ?? json["delta"]?.string ?? json["mp3"]?.string ?? json["data"]?.string,
               let mp3Data = Data(base64Encoded: b64),
               !mp3Data.isEmpty {
                receivedAudioForResponse = true
                state = .botSpeaking
                playMP3ResponseAudio(mp3Data)
            }
        case "response.done":
            let respId = json["response"]?["id"]?.text ?? json["response_id"]?.text
            let itemId = json["item"]?["id"]?.text ?? json["item_id"]?.text ?? json["itemId"]?.text
            if isStaleCancelledEvent(responseId: respId, itemId: itemId) { break }
            commitPendingBotTranscriptIfNeeded()
            responseDoneReceivedForItem = true
            responseCompletedNonce += 1
            let audioStillPlaying = !mp3Queue.isEmpty || isDecodingMP3 || activeMP3DataForTesting != nil || pendingPCMBufferCount > 0
            if !audioStillPlaying {
                completeBotPlaybackIfIdle()
            }
        case "response.cancelled", "output_audio_buffer.stopped":
            let respId = json["response"]?["id"]?.text ?? json["response_id"]?.text
            let itemId = json["item"]?["id"]?.text ?? json["item_id"]?.text ?? json["itemId"]?.text
            recordCancelledResponse(responseId: respId, itemId: itemId)
            commitPendingBotTranscriptIfNeeded()
            outputLevel = 0
            speakerWaveformBins = Array(repeating: 0, count: 12)
            rmsHistory = Array(repeating: 0, count: 18)
            if state != .userSpeaking {
                hasUncommittedSpeech = false
            }
            if state == .botSpeaking {
                state = .listening
            }
        case "voice.main_thread_update":
            // Spoken notices arrive separately via response.audio_transcript.* when the call is idle.
            break
        case "error":
            let errCode = json["error"]?["code"]?.text ?? json["code"]?.text ?? ""
            let rawMsg = json["error"]?["message"]?.text ?? json["message"]?.text ?? ""
            let resolvedMsg: String
            if errCode == "voice_llm_failed" {
                resolvedMsg = rawMsg.isEmpty
                    ? L10n.t("语音模型调用失败，请检查模型配置", "Voice model failed. Check model configuration.")
                    : L10n.t("语音模型调用失败：\(rawMsg)", "Voice model failed: \(rawMsg)")
            } else if errCode == "voice_empty_reply" {
                resolvedMsg = rawMsg.isEmpty
                    ? L10n.t("语音模型返回空内容，可尝试降低推理强度或切换更快的通话模型", "Voice model returned an empty reply. Try lowering effort or selecting a faster voice model.")
                    : L10n.t("语音模型返回空内容：\(rawMsg)", "Voice model returned an empty reply: \(rawMsg)")
            } else {
                resolvedMsg = rawMsg.isEmpty ? L10n.t("语音通话发生错误", "Voice call error") : rawMsg
            }
            failCall(resolvedMsg)
        default:
            break
        }
    }

    private func completeBotPlaybackIfIdle() {
        lastBotPlaybackEndedAtMs = Date().timeIntervalSince1970 * 1000
        clearSuppressedMicPreRoll()
        outputLevel = 0
        speakerWaveformBins = Array(repeating: 0, count: 12)
        rmsHistory = Array(repeating: 0, count: 18)
        hasUncommittedSpeech = false
        if responseDoneReceivedForItem {
            sendPlaybackDoneIfNeeded()
        }
        if state == .botSpeaking {
            state = .listening
        }
        if let ending = pendingRemoteEndEnding {
            schedulePendingRemoteEnd(
                delayNs: 350_000_000,
                generation: callGeneration,
                ending: ending,
                reason: pendingRemoteEndReason
            )
        }
    }

    private func schedulePendingRemoteEnd(delayNs: UInt64, generation: Int, ending: String, reason: String?) {
        pendingRemoteEndTask?.cancel()
        pendingRemoteEndTask = Task.detached { [weak self] in
            try? await Task.sleep(nanoseconds: delayNs)
            guard !Task.isCancelled else { return }
            await MainActor.run { [weak self] in
                guard let self, self.callGeneration == generation else { return }
                self.finalizePendingRemoteEnd(ending: ending, reason: reason)
            }
        }
    }

    private func playMP3ResponseAudio(_ data: Data) {
        enqueueMP3ResponseAudio(data)
    }

    private func enqueueMP3ResponseAudio(_ data: Data) {
        guard !data.isEmpty else { return }
        let maxBytes = maxMP3QueueBytesForTesting ?? Self.maxMP3QueueBytes
        guard maxBytes > 0, data.count <= maxBytes, mp3QueueBytes + data.count <= maxBytes else {
            return
        }
        mp3Queue.append(data)
        mp3QueueBytes += data.count
        if !isDecodingMP3 && activeMP3DataForTesting == nil {
            playNextMP3FromQueue()
        }
    }

    func finishCurrentMP3ChunkForTesting() {
        handleMP3ChunkDidFinish()
    }

    private func playNextMP3FromQueue() {
        guard !mp3Queue.isEmpty else {
            isDecodingMP3 = false
            activeMP3DataForTesting = nil
            if pendingPCMBufferCount == 0 {
                completeBotPlaybackIfIdle()
            }
            return
        }
        let nextData = mp3Queue.removeFirst()
        mp3QueueBytes = max(0, mp3QueueBytes - nextData.count)
        if let factory = mp3PlaybackFactoryForTesting {
            activeMP3DataForTesting = nextData
            if !factory(nextData) {
                activeMP3DataForTesting = nil
                playNextMP3FromQueue()
            }
            return
        }
        if let decoder = mp3DecoderForTesting {
            if let pcmBuffer = decoder(nextData), pcmBuffer.frameLength > 0 {
                scheduledMP3PCMBufferCountForTesting += 1
                let (rms, bins) = Self.floatBufferWaveform(buffer: pcmBuffer, binCount: 12)
                schedulePCMFloatBufferPlayback(pcmBuffer, fallbackRMS: rms, fallbackBins: bins)
            }
            playNextMP3FromQueue()
            return
        }

        isDecodingMP3 = true
        let gen = callGeneration
        let mp3Gen = mp3PlaybackGeneration
        let epoch = playbackEpoch
        let targetSampleRate = playbackFloatFormat.sampleRate
        Task { @MainActor [weak self] in
            let decodedBox = await Task.detached(priority: .userInitiated) {
                Self.decodeMP3DataToPCMBuffer(nextData, targetSampleRate: targetSampleRate)
            }.value
            guard let self, self.callGeneration == gen, self.mp3PlaybackGeneration == mp3Gen else { return }
            guard self.playbackEpoch == epoch else {
                self.isDecodingMP3 = false
                if !self.mp3Queue.isEmpty {
                    self.playNextMP3FromQueue()
                }
                return
            }
            if let decodedBox, decodedBox.buffer.frameLength > 0 {
                let (rms, bins) = Self.floatBufferWaveform(buffer: decodedBox.buffer, binCount: 12)
                self.schedulePCMFloatBufferPlayback(decodedBox.buffer, fallbackRMS: rms, fallbackBins: bins)
            }
            self.playNextMP3FromQueue()
        }
    }

    private func handleMP3ChunkDidFinish() {
        activeMP3DataForTesting = nil
        playNextMP3FromQueue()
    }

    private func stopMP3Playback() {
        mp3Queue.removeAll()
        mp3QueueBytes = 0
        mp3PlaybackGeneration += 1
        isDecodingMP3 = false
        activeMP3DataForTesting = nil
    }

    public func transferCall(toAgentId: String, reason: String? = nil) async -> Bool {
        guard let fromAgentId = activeAgentId, !fromAgentId.isEmpty,
              let callId = activeCallId, !callId.isEmpty,
              !toAgentId.isEmpty else {
            return false
        }
        do {
            _ = try await http.transferVoiceCall(
                callId: callId,
                fromAgentId: fromAgentId,
                toAgentId: toAgentId,
                reason: reason,
                turns: recordedTurns
            )
            stopPlaybackForBargeIn()
            activeAgentId = toAgentId
            if state == .botSpeaking || state == .userSpeaking {
                state = .listening
            }
            return true
        } catch {
            return false
        }
    }

    private func enqueuePCM16Playback(_ pcm16Data: Data) {
        let sampleCount = pcm16Data.count / MemoryLayout<Int16>.size
        guard sampleCount > 0 else { return }
        let (rms, bins) = Self.pcm16Waveform(data: pcm16Data, binCount: 12)

        guard let buffer = AVAudioPCMBuffer(pcmFormat: playbackFloatFormat, frameCapacity: AVAudioFrameCount(sampleCount)),
              let floatData = buffer.floatChannelData?[0] else {
            if playbackStartedAt == nil {
                playbackStartedAt = Date()
            }
            scheduledAudioBytesForItem += pcm16Data.count
            setOutputLevelThrottled(rms, bins: bins)
            return
        }
        buffer.frameLength = AVAudioFrameCount(sampleCount)

        pcm16Data.withUnsafeBytes { raw in
            let samples = raw.bindMemory(to: Int16.self)
            for i in 0..<sampleCount {
                floatData[i] = Float(Int16(littleEndian: samples[i])) / 32768.0
            }
        }
        schedulePCMFloatBufferPlayback(buffer, fallbackRMS: rms, fallbackBins: bins)
    }

    private func schedulePCMFloatBufferPlayback(
        _ buffer: AVAudioPCMBuffer,
        fallbackRMS: Float,
        fallbackBins: [Float]
    ) {
        guard buffer.frameLength > 0 else { return }
        let isFirstBufferOfItem = (scheduledAudioBytesForItem == 0)
        if playbackStartedAt == nil {
            playbackStartedAt = Date()
        }

        guard let player = playerNode else {
            scheduledAudioBytesForItem += Int(buffer.frameLength) * MemoryLayout<Int16>.size
            setOutputLevelThrottled(fallbackRMS, bins: fallbackBins)
            return
        }
        if let eng = audioEngine, !eng.isRunning {
            try? eng.start()
        }
        if !player.isPlaying {
            player.play()
        }
        if isFirstBufferOfItem,
           let nodeTime = player.lastRenderTime,
           (nodeTime.isSampleTimeValid || nodeTime.isHostTimeValid),
           let playerTime = player.playerTime(forNodeTime: nodeTime),
           playerTime.sampleRate > 0,
           playerTime.sampleTime >= 0 {
            playedSampleFramesBase = playerTime.sampleTime
        }
        scheduledAudioBytesForItem += Int(buffer.frameLength) * MemoryLayout<Int16>.size
        if speakerMixerNode == nil {
            setOutputLevelThrottled(fallbackRMS, bins: fallbackBins)
        }
        pendingPCMBufferCount += 1
        let gen = callGeneration
        let epoch = playbackEpoch
        let completionWork: @Sendable () -> Void = { [weak self] in
            Task { @MainActor [weak self] in
                guard let self, self.callGeneration == gen, self.playbackEpoch == epoch else { return }
                self.pendingPCMBufferCount = max(0, self.pendingPCMBufferCount - 1)
                let noPendingMP3 = self.mp3Queue.isEmpty && !self.isDecodingMP3 && self.activeMP3DataForTesting == nil
                if self.pendingPCMBufferCount == 0 && noPendingMP3 && self.responseDoneReceivedForItem {
                    self.completeBotPlaybackIfIdle()
                }
            }
        }
        lastScheduledPCMCompletionForTesting = completionWork
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { _ in
            completionWork()
        }
    }

    internal nonisolated static func decodeAudioDataToPCMBufferForTesting(
        _ data: Data,
        targetSampleRate: Double = 24_000
    ) -> AVAudioPCMBuffer? {
        decodeMP3DataToPCMBuffer(data, targetSampleRate: targetSampleRate)?.buffer
    }

    private nonisolated static func decodeMP3DataToPCMBuffer(_ data: Data, targetSampleRate: Double) -> PCMBufferBox? {
        guard !data.isEmpty else { return nil }
        let isRiffWav = data.count >= 12
            && data[data.startIndex] == 0x52 // 'R'
            && data[data.startIndex + 1] == 0x49 // 'I'
            && data[data.startIndex + 2] == 0x46 // 'F'
            && data[data.startIndex + 3] == 0x46 // 'F'
            && data[data.startIndex + 8] == 0x57 // 'W'
            && data[data.startIndex + 9] == 0x41 // 'A'
            && data[data.startIndex + 10] == 0x56 // 'V'
            && data[data.startIndex + 11] == 0x45 // 'E'
        let ext = isRiffWav ? "wav" : "mp3"
        let tempURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("rokbot-tts-\(UUID().uuidString).\(ext)")
        do {
            try data.write(to: tempURL, options: .atomic)
        } catch {
            return nil
        }
        defer {
            try? FileManager.default.removeItem(at: tempURL)
        }

        guard let audioFile = try? AVAudioFile(forReading: tempURL),
              let targetFormat = AVAudioFormat(
                  commonFormat: .pcmFormatFloat32,
                  sampleRate: targetSampleRate,
                  channels: 1,
                  interleaved: false
              ) else {
            return nil
        }

        let sourceFormat = audioFile.processingFormat
        let chunkFrames: AVAudioFrameCount = 4096
        var allSamples: [Float] = []

        if sourceFormat == targetFormat {
            guard let readBuffer = AVAudioPCMBuffer(pcmFormat: sourceFormat, frameCapacity: chunkFrames) else {
                return nil
            }
            while true {
                readBuffer.frameLength = 0
                do {
                    try audioFile.read(into: readBuffer)
                } catch {
                    break
                }
                let count = Int(readBuffer.frameLength)
                if count <= 0 { break }
                if let ch = readBuffer.floatChannelData?[0] {
                    allSamples.append(contentsOf: UnsafeBufferPointer(start: ch, count: count))
                }
            }
        } else {
            guard let converter = AVAudioConverter(from: sourceFormat, to: targetFormat),
                  let inputBuffer = AVAudioPCMBuffer(pcmFormat: sourceFormat, frameCapacity: chunkFrames),
                  let outputChunk = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: chunkFrames) else {
                return nil
            }

            nonisolated(unsafe) var hitEOF = false
            nonisolated(unsafe) let safeInputBuffer = inputBuffer
            var conversionError: NSError?
            var emptyStallCount = 0

            while true {
                outputChunk.frameLength = 0
                let status = converter.convert(to: outputChunk, error: &conversionError) { _, outStatus in
                    if hitEOF {
                        outStatus.pointee = .endOfStream
                        return nil
                    }
                    safeInputBuffer.frameLength = 0
                    do {
                        try audioFile.read(into: safeInputBuffer)
                    } catch {
                        hitEOF = true
                        outStatus.pointee = .endOfStream
                        return nil
                    }
                    if safeInputBuffer.frameLength > 0 {
                        outStatus.pointee = .haveData
                        return safeInputBuffer
                    }
                    hitEOF = true
                    outStatus.pointee = .endOfStream
                    return nil
                }

                let produced = Int(outputChunk.frameLength)
                if produced > 0, let ch = outputChunk.floatChannelData?[0] {
                    allSamples.append(contentsOf: UnsafeBufferPointer(start: ch, count: produced))
                    emptyStallCount = 0
                } else {
                    emptyStallCount += 1
                }

                if conversionError != nil ||
                    status == .error ||
                    status == .endOfStream ||
                    (hitEOF && produced == 0) ||
                    emptyStallCount >= 4 {
                    break
                }
            }
        }

        guard !allSamples.isEmpty,
              let finalBuffer = AVAudioPCMBuffer(
                  pcmFormat: targetFormat,
                  frameCapacity: AVAudioFrameCount(allSamples.count)
              ),
              let dst = finalBuffer.floatChannelData?[0] else {
            return nil
        }
        finalBuffer.frameLength = AVAudioFrameCount(allSamples.count)
        allSamples.withUnsafeBufferPointer { src in
            if let base = src.baseAddress {
                dst.update(from: base, count: allSamples.count)
            }
        }
        return PCMBufferBox(finalBuffer)
    }

    private func sendEvent(_ dict: [String: String]) {
        sendJSONPayload(dict)
    }

    private func sendJSONPayload(_ dict: [String: Any]) {
        onOutboundEventForTesting?(dict)
        guard let ws = webSocket,
              let data = try? JSONSerialization.data(withJSONObject: dict),
              let text = String(data: data, encoding: .utf8) else { return }
        Task {
            try? await ws.send(.string(text))
        }
    }

    private nonisolated static func pcm16Waveform(data: Data, binCount: Int) -> (Float, [Float]) {
        let sampleCount = data.count / MemoryLayout<Int16>.size
        guard sampleCount > 0, binCount > 0 else {
            return (0, Array(repeating: 0, count: max(1, binCount)))
        }
        var sumSquares: Float = 0
        var bins = Array(repeating: Float(0), count: binCount)
        let stride = max(1, sampleCount / binCount)
        data.withUnsafeBytes { raw in
            let samples = raw.bindMemory(to: Int16.self)
            for b in 0..<binCount {
                let start = b * stride
                let end = (b == binCount - 1) ? sampleCount : min(sampleCount, start + stride)
                guard start < end else { continue }
                var binSum: Float = 0
                for i in start..<end {
                    let s = Float(Int16(littleEndian: samples[i])) / 32768.0
                    binSum += s * s
                    sumSquares += s * s
                }
                let binRms = sqrt(binSum / Float(end - start))
                bins[b] = min(1.0, binRms * 3.5)
            }
        }
        let overall = min(1.0, sqrt(sumSquares / Float(sampleCount)) * 3.5)
        return (overall, bins)
    }

    private nonisolated static func floatBufferWaveform(buffer: AVAudioPCMBuffer, binCount: Int) -> (Float, [Float]) {
        guard let ch = buffer.floatChannelData?[0], buffer.frameLength > 0, binCount > 0 else {
            return (0, Array(repeating: 0, count: max(1, binCount)))
        }
        let count = Int(buffer.frameLength)
        var totalSum: Float = 0
        var bins = Array(repeating: Float(0), count: binCount)
        let stride = max(1, count / binCount)
        for b in 0..<binCount {
            let start = b * stride
            let end = (b == binCount - 1) ? count : min(count, start + stride)
            guard start < end else { continue }
            var binSum: Float = 0
            for i in start..<end {
                let s = ch[i]
                binSum += s * s
                totalSum += s * s
            }
            bins[b] = min(1.0, sqrt(binSum / Float(end - start)) * 3.5)
        }
        let overall = min(1.0, sqrt(totalSum / Float(count)) * 3.5)
        return (overall, bins)
    }

    private nonisolated static func spreadScalarIntoBins(_ level: Float, count: Int, phase: Double) -> [Float] {
        guard count > 0 else { return [] }
        return (0..<count).map { idx in
            let mod = Float(0.65 + 0.35 * abs(sin(phase + Double(idx) * 0.72)))
            return min(1.0, level * mod)
        }
    }

    private nonisolated static func convertToPCM16(buffer: AVAudioPCMBuffer, converter: AVAudioConverter?, targetFormat: AVAudioFormat) -> Data? {
        guard let converter else { return nil }
        let ratio = targetFormat.sampleRate / buffer.format.sampleRate
        let outFrames = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 32
        guard let outBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: outFrames) else { return nil }
        nonisolated(unsafe) var consumed = false
        let inputCopy = buffer
        var err: NSError?
        converter.convert(to: outBuffer, error: &err) { _, outStatus in
            if consumed {
                outStatus.pointee = .noDataNow
                return nil
            }
            consumed = true
            outStatus.pointee = .haveData
            return inputCopy
        }
        guard err == nil, outBuffer.frameLength > 0, let ptr = outBuffer.int16ChannelData?[0] else { return nil }
        return Data(bytes: ptr, count: Int(outBuffer.frameLength) * MemoryLayout<Int16>.size)
    }

    private nonisolated static func rmsLevel(buffer: AVAudioPCMBuffer) -> Float {
        guard let ch = buffer.floatChannelData?[0], buffer.frameLength > 0 else { return 0 }
        let count = Int(buffer.frameLength)
        var sum: Float = 0
        for i in 0..<count {
            sum += ch[i] * ch[i]
        }
        return min(1.0, sqrt(sum / Float(count)) * 4.0)
    }
}

// MARK: - Dictation WAV Recorder & TTS Player

public enum DictationError: LocalizedError, Sendable {
    case permissionDenied
    case recorderUnavailable

    public var errorDescription: String? {
        switch self {
        case .permissionDenied:
            return L10n.t("请在系统设置中允许 RokBot 访问麦克风", "Please allow microphone access in Settings")
        case .recorderUnavailable:
            return L10n.t("无法启动语音录制", "Unable to start voice recording")
        }
    }
}

private final class TTSPlayerDelegateBridge: NSObject, AVAudioPlayerDelegate, @unchecked Sendable {
    var onFinished: (@Sendable () -> Void)?

    func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        onFinished?()
    }

    func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: (any Error)?) {
        onFinished?()
    }
}

@MainActor
@Observable
public final class AudioHelper {
    public private(set) var isRecording: Bool = false
    public private(set) var isDictationPaused: Bool = false
    public private(set) var recordingLevel: Float = 0
    public private(set) var recordingDurationSec: TimeInterval = 0
    public private(set) var micPermissionDenied: Bool = false
    public private(set) var isPlayingTTS: Bool = false
    public private(set) var isTTSPaused: Bool = false
    public private(set) var ttsLabel: String? = nil

    @ObservationIgnored nonisolated(unsafe) private var recorder: AVAudioRecorder?
    @ObservationIgnored nonisolated(unsafe) private var player: AVAudioPlayer?
    @ObservationIgnored nonisolated(unsafe) private var playerDelegate: TTSPlayerDelegateBridge?
    @ObservationIgnored nonisolated(unsafe) private var streamPlayer: AVPlayer?
    @ObservationIgnored nonisolated(unsafe) private var streamEndObserver: NSObjectProtocol?
    @ObservationIgnored nonisolated(unsafe) private var streamFailObserver: NSObjectProtocol?
    private var onStreamFinished: (@MainActor () -> Void)?
    private var onAudioDataFinished: (@MainActor @Sendable () -> Void)?
    private var playbackGeneration: UInt64 = 0
    private var dictationGeneration: UInt64 = 0
    @ObservationIgnored nonisolated(unsafe) private var tempFileURL: URL?
    @ObservationIgnored nonisolated(unsafe) private var meterTask: Task<Void, Never>?
    private var recordingStartedAt: Date?
    private var accumulatedRecordingSec: TimeInterval = 0

    package nonisolated(unsafe) static var onDictationIOEventForTesting: (@Sendable (_ event: String, _ isMainThread: Bool) -> Void)?

    private nonisolated static func emitDictationIOEvent(_ event: String) {
        onDictationIOEventForTesting?(event, Thread.isMainThread)
    }

    public init() {}

    package func setDictationTempFileForTesting(_ url: URL, isRecording: Bool = true) {
        self.tempFileURL = url
        self.isRecording = isRecording
        self.isDictationPaused = false
    }

    deinit {
        let wasActive = (recorder != nil || player != nil || streamPlayer != nil)
        meterTask?.cancel()
        meterTask = nil
        recorder?.stop()
        recorder = nil
        if let url = tempFileURL {
            try? FileManager.default.removeItem(at: url)
            tempFileURL = nil
        }
        if let obs = streamEndObserver {
            NotificationCenter.default.removeObserver(obs)
            streamEndObserver = nil
        }
        if let obs = streamFailObserver {
            NotificationCenter.default.removeObserver(obs)
            streamFailObserver = nil
        }
        streamPlayer?.pause()
        streamPlayer = nil
        player?.delegate = nil
        player?.stop()
        player = nil
        playerDelegate = nil
        if wasActive {
            Self.deactivateAudioSessionOffMain(reason: "audioHelper.deinit.deactivate")
        }
    }

    public func ensureMicrophonePermission() async -> Bool {
#if os(iOS)
        if #available(iOS 17.0, *) {
            switch AVAudioApplication.shared.recordPermission {
            case .granted:
                micPermissionDenied = false
                return true
            case .denied:
                micPermissionDenied = true
                return false
            case .undetermined:
                let granted = await AVAudioApplication.requestRecordPermission()
                micPermissionDenied = !granted
                return granted
            @unknown default:
                return false
            }
        } else {
            return await withCheckedContinuation { cont in
                AVAudioSession.sharedInstance().requestRecordPermission { granted in
                    Task { @MainActor in
                        self.micPermissionDenied = !granted
                    }
                    cont.resume(returning: granted)
                }
            }
        }
#else
        return true
#endif
    }

    private nonisolated static func configureDictationAudioSessionOffMain() throws {
        VoiceCallEngine.onAudioSessionQueueEventForTesting?("dictation.activate", Thread.isMainThread)
#if os(iOS)
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker])
        try session.setActive(true)
#endif
    }

    private nonisolated static func configurePlaybackAudioSessionOffMain() {
        VoiceCallEngine.onAudioSessionQueueEventForTesting?("playback.activate", Thread.isMainThread)
#if os(iOS) && !targetEnvironment(simulator)
        let session = AVAudioSession.sharedInstance()
        try? session.setCategory(.playback, mode: .spokenAudio, options: [.duckOthers])
        try? session.setActive(true)
#endif
    }

    private nonisolated static func deactivateAudioSessionOffMain(reason: String) {
        VoiceCallEngine.audioSessionQueue.async {
            VoiceCallEngine.onAudioSessionQueueEventForTesting?(reason, Thread.isMainThread)
#if os(iOS)
            try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
#endif
        }
    }

    private nonisolated static func runOnAudioSessionQueueSync(_ work: @escaping @Sendable () -> Void) {
        if DispatchQueue.getSpecific(key: VoiceCallEngine.audioSessionQueueSpecificKey) != nil {
            work()
            return
        }
        let sem = DispatchSemaphore(value: 0)
        VoiceCallEngine.audioSessionQueue.async {
            work()
            sem.signal()
        }
        sem.wait()
    }

    public func requestAndStartDictationRecording() async throws {
        dictationGeneration &+= 1
        let gen = dictationGeneration
        let granted = await ensureMicrophonePermission()
        guard granted else {
            throw DictationError.permissionDenied
        }
        guard gen == dictationGeneration, !Task.isCancelled else {
            return
        }
        try await startDictationRecording(expectedGeneration: gen)
    }

    public func startDictationRecording() async throws {
        dictationGeneration &+= 1
        try await startDictationRecording(expectedGeneration: dictationGeneration)
    }

    private func startDictationRecording(expectedGeneration gen: UInt64) async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, any Error>) in
            VoiceCallEngine.audioSessionQueue.async {
                do {
                    try Self.configureDictationAudioSessionOffMain()
                    cont.resume(returning: ())
                } catch {
                    cont.resume(throwing: error)
                }
            }
        }
        guard gen == dictationGeneration, !Task.isCancelled else {
            Self.deactivateAudioSessionOffMain(reason: "dictation.cancelledBeforeStart.deactivate")
            return
        }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("rokbot-dict-\(UUID().uuidString).wav")
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVSampleRateKey: 16_000,
            AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16,
            AVLinearPCMIsFloatKey: false,
            AVLinearPCMIsBigEndianKey: false,
        ]
        do {
            let rec = try AVAudioRecorder(url: url, settings: settings)
            rec.isMeteringEnabled = true
            guard rec.record() else {
                throw DictationError.recorderUnavailable
            }
            recorder = rec
        } catch {
            try? FileManager.default.removeItem(at: url)
            Self.deactivateAudioSessionOffMain(reason: "dictation.startFailed.deactivate")
            throw error
        }
        tempFileURL = url
        recordingStartedAt = Date()
        accumulatedRecordingSec = 0
        recordingDurationSec = 0
        recordingLevel = 0
        isDictationPaused = false
        isRecording = true

        startMeterLoop()
    }

    public func pauseDictationRecording() {
        guard isRecording, !isDictationPaused, let recorder else { return }
        if let started = recordingStartedAt {
            accumulatedRecordingSec += Date().timeIntervalSince(started)
        }
        recordingStartedAt = nil
        recorder.pause()
        isDictationPaused = true
        recordingLevel = 0
        recordingDurationSec = accumulatedRecordingSec
        meterTask?.cancel()
        meterTask = nil
    }

    public func resumeDictationRecording() {
        guard isRecording, isDictationPaused, let recorder else { return }
        guard recorder.record() else { return }
        recordingStartedAt = Date()
        isDictationPaused = false
        startMeterLoop()
    }

    private func startMeterLoop() {
        meterTask?.cancel()
        meterTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 60_000_000)
                guard !Task.isCancelled, let self, let r = self.recorder, r.isRecording else { break }
                r.updateMeters()
                let db = r.averagePower(forChannel: 0)
                let norm = max(0.0, min(1.0, (db + 52.0) / 48.0))
                self.recordingLevel = norm
                if let started = self.recordingStartedAt {
                    self.recordingDurationSec = self.accumulatedRecordingSec + Date().timeIntervalSince(started)
                }
            }
        }
    }

    private nonisolated static func buildDictationWavSnapshot(from raw: Data) -> Data? {
        emitDictationIOEvent("dictation.snapshot.wavHeader")
        guard raw.count > 44 else { return nil }
        // Locate "data" chunk marker (0x64 0x61 0x74 0x61) or fall back to byte 44.
        let dataMarker: [UInt8] = [0x64, 0x61, 0x74, 0x61]
        var pcmOffset = 44
        let searchEnd = min(raw.count - 8, 256)
        if searchEnd > 12 {
            for idx in 12..<searchEnd {
                if raw[idx] == dataMarker[0] &&
                    raw[idx + 1] == dataMarker[1] &&
                    raw[idx + 2] == dataMarker[2] &&
                    raw[idx + 3] == dataMarker[3] {
                    pcmOffset = idx + 8
                    break
                }
            }
        }
        guard raw.count > pcmOffset else { return nil }
        let pcm = raw.subdata(in: pcmOffset..<raw.count)
        guard pcm.count >= 8_000 else { return nil }

        let sampleRate: UInt32 = 16_000
        let channels: UInt16 = 1
        let bitsPerSample: UInt16 = 16
        let byteRate = sampleRate * UInt32(channels) * UInt32(bitsPerSample / 8)
        let blockAlign = channels * (bitsPerSample / 8)
        let dataSize = UInt32(pcm.count)
        let riffSize = dataSize + 36

        var header = Data(capacity: 44 + pcm.count)
        header.append(contentsOf: [0x52, 0x49, 0x46, 0x46]) // RIFF
        withUnsafeBytes(of: riffSize.littleEndian) { header.append(contentsOf: $0) }
        header.append(contentsOf: [0x57, 0x41, 0x56, 0x45]) // WAVE
        header.append(contentsOf: [0x66, 0x6D, 0x74, 0x20]) // fmt 
        withUnsafeBytes(of: UInt32(16).littleEndian) { header.append(contentsOf: $0) }
        withUnsafeBytes(of: UInt16(1).littleEndian) { header.append(contentsOf: $0) }
        withUnsafeBytes(of: channels.littleEndian) { header.append(contentsOf: $0) }
        withUnsafeBytes(of: sampleRate.littleEndian) { header.append(contentsOf: $0) }
        withUnsafeBytes(of: byteRate.littleEndian) { header.append(contentsOf: $0) }
        withUnsafeBytes(of: blockAlign.littleEndian) { header.append(contentsOf: $0) }
        withUnsafeBytes(of: bitsPerSample.littleEndian) { header.append(contentsOf: $0) }
        header.append(contentsOf: [0x64, 0x61, 0x74, 0x61]) // data
        withUnsafeBytes(of: dataSize.littleEndian) { header.append(contentsOf: $0) }
        header.append(pcm)
        return header
    }

    public func snapshotDictationWavData() async -> Data? {
        guard isRecording, let url = tempFileURL else { return nil }
        return await Task.detached(priority: .userInitiated) {
            Self.emitDictationIOEvent("dictation.snapshot.read")
            guard let raw = try? Data(contentsOf: url) else { return nil }
            return Self.buildDictationWavSnapshot(from: raw)
        }.value
    }

    public func snapshotDictationWavBase64(minByteCount: Int = 0) async -> (byteCount: Int, base64: String)? {
        guard isRecording, let url = tempFileURL else { return nil }
        return await Task.detached(priority: .userInitiated) {
            Self.emitDictationIOEvent("dictation.snapshot.read")
            guard let raw = try? Data(contentsOf: url),
                  let wav = Self.buildDictationWavSnapshot(from: raw),
                  wav.count >= minByteCount else {
                return nil
            }
            Self.emitDictationIOEvent("dictation.snapshot.base64")
            return (wav.count, wav.base64EncodedString())
        }.value
    }

    private func finalizeStoppedDictationOnMain() -> URL? {
        dictationGeneration &+= 1
        let wasActive = (recorder != nil || isRecording)
        meterTask?.cancel()
        meterTask = nil
        recorder?.stop()
        recorder = nil
        isRecording = false
        isDictationPaused = false
        recordingLevel = 0
        recordingDurationSec = 0
        accumulatedRecordingSec = 0
        recordingStartedAt = nil
        if wasActive {
            Self.deactivateAudioSessionOffMain(reason: "dictation.stop.deactivate")
        }
        guard let url = tempFileURL else { return nil }
        tempFileURL = nil
        return url
    }

    public func stopDictationRecording() -> Data? {
        guard let url = finalizeStoppedDictationOnMain() else { return nil }
        defer { try? FileManager.default.removeItem(at: url) }
        return try? Data(contentsOf: url)
    }

    public func stopDictationRecordingAsync() async -> Data? {
        guard let url = finalizeStoppedDictationOnMain() else { return nil }
        return await Task.detached(priority: .userInitiated) {
            defer { try? FileManager.default.removeItem(at: url) }
            Self.emitDictationIOEvent("dictation.stop.read")
            return try? Data(contentsOf: url)
        }.value
    }

    public func stopDictationWavBase64(skipBase64IfByteCountEquals cachedByteCount: Int? = nil) async -> (byteCount: Int, base64: String?)? {
        guard let url = finalizeStoppedDictationOnMain() else { return nil }
        return await Task.detached(priority: .userInitiated) {
            defer { try? FileManager.default.removeItem(at: url) }
            Self.emitDictationIOEvent("dictation.stop.read")
            guard let data = try? Data(contentsOf: url) else { return nil }
            if let cachedByteCount, data.count == cachedByteCount {
                return (data.count, nil)
            }
            Self.emitDictationIOEvent("dictation.stop.base64")
            return (data.count, data.base64EncodedString())
        }.value
    }

    public func cancelDictationRecording() {
        dictationGeneration &+= 1
        let wasActive = (recorder != nil || isRecording)
        meterTask?.cancel()
        meterTask = nil
        recorder?.stop()
        recorder = nil
        isRecording = false
        isDictationPaused = false
        recordingLevel = 0
        recordingDurationSec = 0
        accumulatedRecordingSec = 0
        recordingStartedAt = nil
        if wasActive {
            Self.deactivateAudioSessionOffMain(reason: "dictation.cancel.deactivate")
        }
        if let url = tempFileURL {
            try? FileManager.default.removeItem(at: url)
        }
        tempFileURL = nil
    }

    private func configurePlaybackAudioSessionAndWait() {
        Self.runOnAudioSessionQueueSync {
            Self.configurePlaybackAudioSessionOffMain()
        }
    }

    private func configurePlaybackAudioSessionAsync() async {
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            VoiceCallEngine.audioSessionQueue.async {
                Self.configurePlaybackAudioSessionOffMain()
                cont.resume()
            }
        }
    }

    public func playAudioDataAsync(
        _ data: Data,
        label: String? = nil,
        onFinished: (@MainActor @Sendable () -> Void)? = nil
    ) async throws {
        stopPlayback(deactivateSession: false)
        let gen = playbackGeneration
        await configurePlaybackAudioSessionAsync()
        guard gen == playbackGeneration else {
            onFinished?()
            return
        }
        try playAudioData(data, label: label, onFinished: onFinished, configureAudioSession: false)
    }

    public func playAudioData(
        _ data: Data,
        label: String? = nil,
        onFinished: (@MainActor @Sendable () -> Void)? = nil
    ) throws {
        try playAudioData(data, label: label, onFinished: onFinished, configureAudioSession: true)
    }

    private func playAudioData(
        _ data: Data,
        label: String? = nil,
        onFinished: (@MainActor @Sendable () -> Void)? = nil,
        configureAudioSession: Bool
    ) throws {
        stopPlayback(deactivateSession: false)
        if configureAudioSession {
            configurePlaybackAudioSessionAndWait()
        }
        let p: AVAudioPlayer
        do {
            p = try AVAudioPlayer(data: data)
        } catch {
            Self.deactivateAudioSessionOffMain(reason: "playback.error.deactivate")
            throw error
        }
        let bridge = TTSPlayerDelegateBridge()
        bridge.onFinished = { [weak self, weak bridge] in
            Task { @MainActor in
                guard let self, let bridge, self.playerDelegate === bridge else { return }
                let cb = self.onAudioDataFinished
                self.onAudioDataFinished = nil
                self.player?.delegate = nil
                self.player = nil
                self.playerDelegate = nil
                self.isPlayingTTS = false
                self.isTTSPaused = false
                self.ttsLabel = nil
                Self.deactivateAudioSessionOffMain(reason: "playback.finished.deactivate")
                cb?()
            }
        }
        p.delegate = bridge
        p.prepareToPlay()
        guard p.play() else {
            p.delegate = nil
            Self.deactivateAudioSessionOffMain(reason: "playback.playFailed.deactivate")
            onFinished?()
            return
        }
        player = p
        playerDelegate = bridge
        onAudioDataFinished = onFinished
        ttsLabel = label
        isTTSPaused = false
        isPlayingTTS = true
    }

    public func playStreamURLAsync(
        _ url: URL,
        headers: [String: String] = [:],
        label: String? = nil,
        onFinished: (@MainActor () -> Void)? = nil
    ) async {
        stopPlayback(deactivateSession: false)
        let gen = playbackGeneration
        await configurePlaybackAudioSessionAsync()
        guard gen == playbackGeneration else {
            onFinished?()
            return
        }
        playStreamURL(url, headers: headers, label: label, onFinished: onFinished, configureAudioSession: false)
    }

    public func playStreamURL(
        _ url: URL,
        headers: [String: String] = [:],
        label: String? = nil,
        onFinished: (@MainActor () -> Void)? = nil
    ) {
        playStreamURL(url, headers: headers, label: label, onFinished: onFinished, configureAudioSession: true)
    }

    private func playStreamURL(
        _ url: URL,
        headers: [String: String] = [:],
        label: String? = nil,
        onFinished: (@MainActor () -> Void)? = nil,
        configureAudioSession: Bool
    ) {
        stopPlayback(deactivateSession: false)
        if configureAudioSession {
            configurePlaybackAudioSessionAndWait()
        }
        let options: [String: Any] = headers.isEmpty ? [:] : ["AVURLAssetHTTPHeaderFieldsKey": headers]
        let asset = AVURLAsset(url: url, options: options)
        let item = AVPlayerItem(asset: asset)
        let p = AVPlayer(playerItem: item)
        let finishHandler: @MainActor () -> Void = { [weak self] in
            guard let self, self.streamPlayer === p else { return }
            self.stopPlayback()
        }
        streamEndObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { _ in
            Task { @MainActor in
                finishHandler()
            }
        }
        streamFailObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemFailedToPlayToEndTime,
            object: item,
            queue: .main
        ) { _ in
            Task { @MainActor in
                finishHandler()
            }
        }
        streamPlayer = p
        onStreamFinished = onFinished
        ttsLabel = label
        isTTSPaused = false
        isPlayingTTS = true
        p.playImmediately(atRate: 1.0)
    }

    public func pauseTTS() {
        if let streamPlayer, isPlayingTTS {
            streamPlayer.pause()
            isPlayingTTS = false
            isTTSPaused = true
            return
        }
        guard let player, player.isPlaying else { return }
        player.pause()
        isPlayingTTS = false
        isTTSPaused = true
    }

    public func resumeTTS() {
        if let streamPlayer, isTTSPaused {
            streamPlayer.playImmediately(atRate: 1.0)
            isPlayingTTS = true
            isTTSPaused = false
            return
        }
        guard let player, isTTSPaused else { return }
        player.play()
        isPlayingTTS = true
        isTTSPaused = false
    }

    public func stopPlayback() {
        stopPlayback(deactivateSession: true)
    }

    private func stopPlayback(deactivateSession: Bool) {
        playbackGeneration &+= 1
        let wasActive = (streamPlayer != nil || player != nil || isPlayingTTS || isTTSPaused)
        if let obs = streamEndObserver {
            NotificationCenter.default.removeObserver(obs)
            streamEndObserver = nil
        }
        if let obs = streamFailObserver {
            NotificationCenter.default.removeObserver(obs)
            streamFailObserver = nil
        }
        let streamCallback = onStreamFinished
        let audioDataCallback = onAudioDataFinished
        onStreamFinished = nil
        onAudioDataFinished = nil
        streamPlayer?.pause()
        streamPlayer = nil
        player?.delegate = nil
        player?.stop()
        player = nil
        playerDelegate = nil
        isPlayingTTS = false
        isTTSPaused = false
        ttsLabel = nil
        if deactivateSession && wasActive {
            Self.deactivateAudioSessionOffMain(reason: "playback.stop.deactivate")
        }
        streamCallback?()
        audioDataCallback?()
    }
}

/// Coordinates `AVAudioSession` activation/deactivation off `@MainActor` for `VoiceReplayController`.
@MainActor
public final class VoiceReplayAudioSessionCoordinator {
    private var isSessionActive = false
    private var activationGeneration: UInt64 = 0
    private let activeLock = OSAllocatedUnfairLock<Bool>(initialState: false)

    public init() {}

    deinit {
        let wasActive = activeLock.withLock { active -> Bool in
            let prev = active
            active = false
            return prev
        }
        if wasActive {
            VoiceCallEngine.deactivateReplayAudioSession()
        }
    }

    public var isAudioSessionActive: Bool {
        isSessionActive
    }

    /// Activates the replay playback audio session on `VoiceCallEngine.audioSessionQueue`.
    /// Returns `true` if this activation remained current and was not deactivated/superseded while awaiting.
    public func activateForReplay() async -> Bool {
        activationGeneration &+= 1
        let gen = activationGeneration
        isSessionActive = true
        activeLock.withLock { $0 = true }
        await VoiceCallEngine.configureReplayAudioSession()
        return isSessionActive && activationGeneration == gen && !Task.isCancelled
    }

    /// Deactivates the replay audio session on `VoiceCallEngine.audioSessionQueue`
    /// with `.notifyOthersOnDeactivation` if currently active.
    public func deactivateIfActive() {
        activationGeneration &+= 1
        guard isSessionActive else { return }
        isSessionActive = false
        activeLock.withLock { $0 = false }
        VoiceCallEngine.deactivateReplayAudioSession()
    }
}
