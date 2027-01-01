import AVFoundation
import RokBotCore
import SwiftUI
import UIKit

private enum VoiceCallPhase {
    case connecting
    case live
    case reconnecting
    case ending
    case failed
}

private enum VoiceCallActivity {
    case quiet
    case callerSpeaking
    case agentThinking
    case agentSpeaking
}

private struct VoiceLanguagePreset: Identifiable {
    let id: String
    let zh: String
    let en: String
}

private let iosVoiceLanguages: [VoiceLanguagePreset] = [
    VoiceLanguagePreset(id: "auto", zh: "自动", en: "Auto"),
    VoiceLanguagePreset(id: "zh-CN", zh: "中文", en: "Chinese"),
    VoiceLanguagePreset(id: "en-US", zh: "English", en: "English"),
    VoiceLanguagePreset(id: "ja-JP", zh: "日本語", en: "Japanese"),
    VoiceLanguagePreset(id: "ko-KR", zh: "한국어", en: "Korean"),
    VoiceLanguagePreset(id: "es-ES", zh: "Español", en: "Spanish"),
    VoiceLanguagePreset(id: "fr-FR", zh: "Français", en: "French"),
    VoiceLanguagePreset(id: "de-DE", zh: "Deutsch", en: "German"),
]

private let iosVoiceSpeedPresets: [Double] = [0.5, 0.75, 1.0, 1.25, 1.5, 2.0]

private let iosCuratedTtsVoices: [(id: String, name: String, language: String)] = [
    ("zh-CN-XiaoxiaoNeural", "晓晓 · 女声", "zh-CN"),
    ("zh-CN-YunxiNeural", "云希 · 男声", "zh-CN"),
    ("zh-CN-YunjianNeural", "云健 · 沉稳", "zh-CN"),
    ("zh-CN-XiaoyiNeural", "晓伊 · 清新", "zh-CN"),
    ("alloy", "Alloy", "en"),
    ("nova", "Nova", "en"),
    ("shimmer", "Shimmer", "en"),
    ("echo", "Echo", "en"),
    ("fable", "Fable", "en"),
    ("onyx", "Onyx", "en"),
]

@MainActor
private final class VoiceLiveSpeechPlayer: NSObject, ObservableObject, AVAudioPlayerDelegate {
    @Published var isPlaying = false
    private var player: AVAudioPlayer?
    private var fetchTask: Task<Void, Never>?
    private var lastSpokenKey: String = ""

    func stop() {
        fetchTask?.cancel()
        fetchTask = nil
        player?.delegate = nil
        player?.stop()
        player = nil
        isPlaying = false
    }

    func playReplyIfNeeded(
        turnKey: String,
        text: String,
        agentId: String,
        voiceId: String?,
        engine: VoiceCallEngine,
        http: RokBotHTTPClient
    ) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, turnKey != lastSpokenKey else { return }
        lastSpokenKey = turnKey
        stop()

        fetchTask = Task { [weak self] in
            guard let self else { return }
            do {
                let (data, _) = try await http.synthesizeSpeech(
                    text: trimmed,
                    agentId: agentId,
                    voiceId: voiceId
                )
                guard !Task.isCancelled, !data.isEmpty, engine.isCallActive else { return }
                await engine.prepareAudioSessionForFallbackTTS()
                guard !Task.isCancelled, engine.isCallActive else { return }
                let p = try AVAudioPlayer(data: data)
                p.delegate = self
                p.prepareToPlay()
                self.player = p
                self.isPlaying = p.play()
            } catch {
                self.isPlaying = false
            }
        }
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        let playerID = ObjectIdentifier(player)
        Task { @MainActor [weak self] in
            guard let self, let currentPlayer = self.player, ObjectIdentifier(currentPlayer) == playerID else { return }
            self.player = nil
            self.isPlaying = false
        }
    }

    nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: (any Error)?) {
        let playerID = ObjectIdentifier(player)
        Task { @MainActor [weak self] in
            guard let self, let currentPlayer = self.player, ObjectIdentifier(currentPlayer) == playerID else { return }
            self.player = nil
            self.isPlaying = false
        }
    }
}

private enum VoiceSettingsTab: String, CaseIterable {
    case voice
    case speed
    case language
}

/// 1:1 Official Phone-Call Modal Sheet + Minimizable Floating Voice Call Pill + Feedback Sheet.
struct VoiceCallView: View {
    let agent: AgentSummary?
    let agentId: String
    let session: AppSessionViewModel
    @Bindable var engine: VoiceCallEngine
    @Binding var isExpandedPage: Bool
    let onEndCall: () -> Void

    @Environment(\.colorScheme) private var scheme
    @Environment(\.botTint) private var botTint

    @State private var showInlineOptions = false
    @State private var showTranscriptDrawer = false
    @State private var showTransferSheet = false
    @State private var isTransferring = false
    @State private var handoffBannerMessage: String?
    @State private var didEndCall = false
    @State private var selectedVoiceId: String = ""
    @State private var selectedSpeed: Double = 1.0
    @State private var selectedLanguage: String = "auto"
    @State private var vadPacing: VoiceVadPacing = .normal
    @State private var settingsTab: VoiceSettingsTab = .voice
    @State private var isLoadingVoices = false
    @State private var preferenceFeedback: String?
    @State private var liveInputText: String = ""
    @State private var showKeyboardInput: Bool = false
    @State private var isThinkingAfterTurn = false
    @State private var reconnectAttempts = 0
    @State private var reconnectTask: Task<Void, Never>?
    @StateObject private var liveSpeechPlayer = VoiceLiveSpeechPlayer()

    private var accentColor: Color {
        let p = RokBotPalette.forScheme(scheme)
        return botTint.enabled ? botTint.strong : p.blueAccent
    }

    private var onAccentColor: Color {
        let p = RokBotPalette.forScheme(scheme)
        return botTint.enabled ? botTint.onSolid : p.accentText
    }

    private var activeButtonBg: Color {
        let p = RokBotPalette.forScheme(scheme)
        return botTint.enabled ? botTint.strong : p.textPrimary
    }

    private var activeButtonInk: Color {
        let p = RokBotPalette.forScheme(scheme)
        return botTint.enabled ? botTint.onSolid : p.bgCard
    }

    private var isSimulator: Bool {
#if targetEnvironment(simulator)
        return true
#else
        return false
#endif
    }

    private var callPhase: VoiceCallPhase {
        if didEndCall { return .ending }
        switch engine.state {
        case .idle, .connecting:
            return reconnectAttempts > 0 ? .reconnecting : .connecting
        case .listening, .userSpeaking, .botSpeaking:
            return .live
        case .ended:
            return .ending
        case .error:
            return reconnectAttempts < 2 ? .reconnecting : .failed
        }
    }

    private var callActivity: VoiceCallActivity {
        if liveSpeechPlayer.isPlaying || engine.state == .botSpeaking {
            return .agentSpeaking
        }
        if isThinkingAfterTurn {
            return .agentThinking
        }
        if engine.state == .userSpeaking {
            return .callerSpeaking
        }
        return .quiet
    }

    private var voiceCallLivingState: BotLivingState {
        switch callPhase {
        case .connecting, .reconnecting:
            return .spawning
        case .failed:
            return .failed
        case .ending:
            return .idle
        case .live:
            switch callActivity {
            case .agentSpeaking:
                return .streaming
            case .agentThinking:
                return .thinking
            case .callerSpeaking:
                return .listening
            case .quiet:
                return .listening
            }
        }
    }

    private var mergedVoices: [(id: String, name: String, language: String?)] {
        var seen = Set<String>()
        var items: [(id: String, name: String, language: String?)] = []
        for v in engine.voiceOptions.voices where !v.id.isEmpty {
            if seen.insert(v.id).inserted {
                items.append((v.id, v.name.isEmpty ? v.id : v.name, v.language))
            }
        }
        for v in iosCuratedTtsVoices {
            if seen.insert(v.id).inserted {
                items.append((v.id, v.name, v.language))
            }
        }
        if selectedLanguage.hasPrefix("zh") {
            items.sort { ($0.language?.hasPrefix("zh") ?? false) && !($1.language?.hasPrefix("zh") ?? false) }
        } else if selectedLanguage.hasPrefix("en") {
            items.sort { ($0.language?.hasPrefix("en") ?? false) && !($1.language?.hasPrefix("en") ?? false) }
        }
        return items
    }

    var body: some View {
        let _ = session.language
        let p = RokBotPalette.forScheme(scheme)

        ZStack(alignment: .bottom) {
            if isExpandedPage {
                expandedVoiceCallPage(palette: p)
                    .transition(
                        .asymmetric(
                            insertion: .move(edge: .bottom).combined(with: .opacity),
                            removal: .move(edge: .bottom).combined(with: .opacity)
                        )
                    )
                    .zIndex(2)
            }
        }
        .animation(.easeInOut(duration: isExpandedPage ? 0.32 : 0.26), value: isExpandedPage)
        .task(id: agentId) {
            cancelReconnectTask()
            didEndCall = false
            showInlineOptions = false
            showTranscriptDrawer = false
            reconnectAttempts = 0
            selectedLanguage = UserDefaults.standard.string(forKey: "rokbot.voiceLang.\(agentId)") ?? "auto"
            let storedPacing = UserDefaults.standard.string(forKey: "rokbot.voiceVadPacing.\(agentId)")
                .flatMap(VoiceVadPacing.init(rawValue:)) ?? .normal
            vadPacing = storedPacing
            engine.setVADPacing(storedPacing)
            if let saved = await engine.loadSavedVoicePreference(agentId: agentId) {
                selectedVoiceId = saved.resolvedId ?? ""
                if let sp = saved.speed {
                    selectedSpeed = snapSpeed(sp)
                }
            } else {
                selectedVoiceId = engine.selectedVoiceId ?? ""
                selectedSpeed = snapSpeed(engine.selectedSpeed)
            }
            if engine.state == .idle || engine.state == .ended || engine.activeAgentId != agentId {
                let incomingId = session.consumePendingIncomingCallId()
                await engine.startCall(
                    agentId: agentId,
                    voiceId: selectedVoiceId.isEmpty ? nil : selectedVoiceId,
                    speed: selectedSpeed,
                    incomingCallId: incomingId
                )
            }
        }
        .onChange(of: engine.state) { oldVal, newVal in
            if newVal != .error {
                cancelReconnectTask()
            }
            if newVal == .userSpeaking {
                liveSpeechPlayer.stop()
                isThinkingAfterTurn = false
            } else if newVal == .botSpeaking {
                isThinkingAfterTurn = false
            } else if oldVal == .botSpeaking && newVal == .listening {
                isThinkingAfterTurn = false
                triggerFallbackTTSIfNoRealtimeAudio()
            } else if newVal == .ended && !didEndCall {
                didEndCall = true
                isExpandedPage = false
                liveSpeechPlayer.stop()
                if engine.remoteEndEnding == "agent-ended" {
                    let botName = agent?.name ?? "Bot"
                    session.showToast(L10n.t("\(botName) 已挂断通话", "\(botName) ended the call"))
                }
                onEndCall()
            } else if newVal == .error {
                liveSpeechPlayer.stop()
                cancelReconnectTask()
                if !didEndCall && reconnectAttempts < 2 {
                    reconnectAttempts += 1
                    let delayNs = UInt64(reconnectAttempts) * 900_000_000
                    reconnectTask = Task {
                        try? await Task.sleep(nanoseconds: delayNs)
                        guard !Task.isCancelled, !didEndCall else { return }
                        await engine.startCall(
                            agentId: agentId,
                            voiceId: selectedVoiceId.isEmpty ? nil : selectedVoiceId,
                            speed: selectedSpeed,
                            preserveTurns: true
                        )
                        if !Task.isCancelled {
                            reconnectTask = nil
                        }
                    }
                }
            }
        }
        .onChange(of: engine.responseCompletedNonce) { _, _ in
            isThinkingAfterTurn = false
            triggerFallbackTTSIfNoRealtimeAudio()
        }
        .onDisappear {
            cancelReconnectTask()
            liveSpeechPlayer.stop()
        }
        .sheet(isPresented: $showTransferSheet) {
            VoiceCallTransferSheet(
                currentAgentId: agentId,
                candidates: session.home.agents.filter { !$0.isGroup && !$0.isHiddenFromSidebar && $0.id != agentId },
                session: session,
                isTransferring: isTransferring
            ) { target, reason in
                Task {
                    isTransferring = true
                    defer { isTransferring = false }
                    let ok = await session.transferVoiceCall(toAgentId: target.id, reason: reason)
                    if ok {
                        RokBotHaptics.confirm()
                        withAnimation(.spring(response: 0.32, dampingFraction: 0.82)) {
                            handoffBannerMessage = L10n.t("已转接至 \(target.name)", "Transferred to \(target.name)")
                            showTransferSheet = false
                        }
                        Task {
                            try? await Task.sleep(nanoseconds: 3_200_000_000)
                            await MainActor.run {
                                withAnimation(.easeOut(duration: 0.2)) {
                                    handoffBannerMessage = nil
                                }
                            }
                        }
                    } else {
                        RokBotHaptics.reject()
                        session.showToast(L10n.t("转接失败，请重试", "Transfer failed"))
                    }
                }
            }
            .presentationDetents([.medium, .large])
            .presentationCornerRadius(RokBotRadius.sheet)
        }
    }

    private func triggerFallbackTTSIfNoRealtimeAudio() {
        // Never replay /local/audio/speech MP3 when realtime PCM or response.audio.mp3 was already played.
        guard !engine.receivedAudioForResponse else { return }
        let reply = engine.botTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !reply.isEmpty else { return }
        let key = "\(engine.recordedTurns.count):\(reply)"
        liveSpeechPlayer.playReplyIfNeeded(
            turnKey: key,
            text: reply,
            agentId: agentId,
            voiceId: selectedVoiceId.isEmpty ? nil : selectedVoiceId,
            engine: engine,
            http: session.http
        )
    }

    private func minimizedFloatingPill(palette p: RokBotPalette) -> some View {
        let isCollapsedPill = !showInlineOptions && !showTranscriptDrawer && callPhase != .failed
        let pillRadius: CGFloat = isCollapsedPill ? 32 : 26

        return VStack(spacing: 8) {
            VStack(spacing: 0) {
                // Minimized Floating Call Pill Row: [ Avatar | Dotted Waveform + Timer/State | ⚙️ | 💬 | ⤢ | 🎤 | 🔴📞 ]
                HStack(spacing: 8) {
                    Button {
                        RokBotHaptics.tick()
                        withAnimation(.spring(response: 0.34, dampingFraction: 0.82)) {
                            isExpandedPage = true
                        }
                    } label: {
                        HStack(spacing: 8) {
                            VoiceCallAvatarPulse(
                                agent: agent,
                                agentId: agentId,
                                session: session,
                                engine: engine
                            )

                            VStack(alignment: .leading, spacing: 3) {
                                VoiceCallDottedWaveform(
                                    engine: engine,
                                    phase: callPhase,
                                    activity: callActivity,
                                    isMuted: engine.isMuted,
                                    accentColor: accentColor,
                                    palette: p,
                                    dotCount: 12
                                )
                                VoiceCallTimerSubtitleRow(
                                    engine: engine,
                                    phase: callPhase,
                                    subtitle: stateSubtitle,
                                    color: callPhase == .failed ? p.danger : stateColor(palette: p)
                                )
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    Spacer(minLength: 4)

                    HStack(spacing: 5) {
                        dockIconButton(
                            icon: showInlineOptions ? "gearshape.fill" : "gearshape",
                            label: L10n.t("音色与设置", "Voice settings"),
                            active: showInlineOptions,
                            palette: p
                        ) {
                            RokBotHaptics.tick()
                            withAnimation(.spring(response: 0.32, dampingFraction: 0.84)) {
                                showInlineOptions.toggle()
                                if showInlineOptions { showTranscriptDrawer = false }
                            }
                            if showInlineOptions && engine.voiceOptions.voices.isEmpty && !isLoadingVoices {
                                Task { await loadVoiceOptions() }
                            }
                        }

                        dockIconButton(
                            icon: showTranscriptDrawer ? "ellipsis.bubble.fill" : "ellipsis.bubble",
                            label: L10n.t("实时字幕", "Live captions"),
                            active: showTranscriptDrawer,
                            palette: p
                        ) {
                            RokBotHaptics.tick()
                            withAnimation(.spring(response: 0.32, dampingFraction: 0.84)) {
                                showTranscriptDrawer.toggle()
                                if showTranscriptDrawer { showInlineOptions = false }
                            }
                        }

                        dockIconButton(
                            icon: "phone.arrow.up.right",
                            label: L10n.t("转接通话", "Transfer"),
                            active: showTransferSheet,
                            palette: p
                        ) {
                            RokBotHaptics.tick()
                            showTransferSheet = true
                        }

                        dockIconButton(
                            icon: "arrow.up.left.and.arrow.down.right",
                            label: L10n.t("展开通话界面", "Expand voice call"),
                            active: false,
                            palette: p
                        ) {
                            RokBotHaptics.tick()
                            withAnimation(.spring(response: 0.34, dampingFraction: 0.82)) {
                                isExpandedPage = true
                            }
                        }

                        dockIconButton(
                            icon: engine.isMuted ? "mic.slash.fill" : "mic",
                            label: engine.isMuted ? L10n.t("取消静音", "Unmute") : L10n.t("静音", "Mute"),
                            active: engine.isMuted,
                            dangerActive: true,
                            palette: p
                        ) {
                            RokBotHaptics.tick()
                            engine.toggleMute()
                        }

                        Button {
                            triggerHangup()
                        } label: {
                            Image(systemName: "phone.down.fill")
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(.white)
                                .frame(width: 34, height: 34)
                                .background(p.danger)
                                .clipShape(Circle())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel(L10n.t("挂断", "End call"))
                    }
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 8)

                if showInlineOptions {
                    modalVoiceOptionsCard(palette: p, compactForLightPill: true)
                        .padding(.horizontal, 10)
                        .padding(.bottom, 10)
                        .transition(.opacity.combined(with: .move(edge: .top)))
                }

                if showTranscriptDrawer {
                    modalRollingCaptionsPanel(palette: p, isLightCard: scheme != .dark)
                        .padding(.horizontal, 10)
                        .padding(.bottom, 10)
                        .transition(.opacity.combined(with: .move(edge: .top)))
                }

                if callPhase == .failed {
                    HStack {
                        Text(engine.errorMessage ?? L10n.t("语音连接已断开", "Voice call disconnected"))
                            .font(.system(size: 12))
                            .foregroundStyle(p.danger)
                            .lineLimit(1)
                        Spacer()
                        Button {
                            RokBotHaptics.tick()
                            cancelReconnectTask()
                            reconnectAttempts = 0
                            Task {
                                await engine.startCall(
                                    agentId: agentId,
                                    voiceId: selectedVoiceId.isEmpty ? nil : selectedVoiceId,
                                    speed: selectedSpeed
                                )
                            }
                        } label: {
                            Text(L10n.t("重连", "Reconnect"))
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(onAccentColor)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 4)
                                .background(accentColor)
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 12)
                    .padding(.bottom, 8)
                }
            }
            .background(.ultraThinMaterial)
            .background(p.bgCard.opacity(scheme == .dark ? 0.86 : 0.92))
            .clipShape(RoundedRectangle(cornerRadius: pillRadius, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: pillRadius, style: .continuous)
                    .stroke(botTint.enabled ? accentColor.opacity(0.32) : p.border.opacity(0.78), lineWidth: RokBotSize.border)
            )
            .shadow(color: Color.black.opacity(scheme == .dark ? 0.34 : 0.11), radius: 14, y: 5)
            .animation(.spring(response: 0.34, dampingFraction: 0.82), value: isCollapsedPill)
        }
        .padding(.horizontal, 12)
        .padding(.top, 52)
        .padding(.bottom, 6)
    }

    private func cancelReconnectTask() {
        reconnectTask?.cancel()
        reconnectTask = nil
    }

    private func triggerHangup() {
        guard !didEndCall else { return }
        cancelReconnectTask()
        didEndCall = true
        isExpandedPage = false
        liveSpeechPlayer.stop()
        RokBotHaptics.heavyClick()
        onEndCall()
    }

    private func sendCurrentTextTurn() {
        let trimmed = liveInputText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, engine.isReadyForTurns else { return }
        liveInputText = ""
        isThinkingAfterTurn = true
        engine.sendVoiceTextTurn(trimmed)
    }

    private func dockIconButton(
        icon: String,
        label: String,
        active: Bool,
        dangerActive: Bool = false,
        palette p: RokBotPalette,
        action: @escaping () -> Void
    ) -> some View {
        let bg: Color = active ? (dangerActive ? p.danger.opacity(0.16) : activeButtonBg) : p.bgSurface2.opacity(0.9)
        let ink: Color = active ? (dangerActive ? p.danger : activeButtonInk) : p.textPrimary
        return Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 13.5, weight: .medium))
                .foregroundStyle(ink)
                .frame(width: 35, height: 35)
                .background(bg)
                .clipShape(Circle())
                .overlay(
                    Circle().stroke(active ? Color.clear : p.border.opacity(0.55), lineWidth: 0.8)
                )
        }
        .buttonStyle(.plain)
        .accessibilityLabel(label)
    }

    private var micPermissionDenied: Bool {
#if os(iOS) && !targetEnvironment(simulator)
        return AVAudioSession.sharedInstance().recordPermission == .denied
#else
        return false
#endif
    }

    private var canTransferCall: Bool {
        session.home.agents.contains { !$0.isHiddenFromSidebar && !$0.isGroup && $0.id != agentId }
    }

    private var audioRouteIcon: String {
        switch engine.outputRoute {
        case .speaker: return "speaker.wave.2.fill"
        case .bluetooth: return "headphones"
        case .earpiece: return "ear"
        }
    }

    private var audioRouteLabel: String {
        switch engine.outputRoute {
        case .speaker: return L10n.t("扬声器", "Speaker")
        case .bluetooth: return L10n.t("蓝牙", "Bluetooth")
        case .earpiece: return L10n.t("听筒", "Earpiece")
        }
    }

    private func expandedVoiceCallPage(palette p: RokBotPalette) -> some View {
        let isDark = p.isDark
        let hasTurns = !engine.recordedTurns.isEmpty || !engine.botTranscript.isEmpty || !engine.userTranscript.isEmpty
        let compactHero = hasTurns || showInlineOptions
        let glowOpacity: Double = callActivity == .agentSpeaking ? (isDark ? 0.21 : 0.11) : (isDark ? 0.14 : 0.07)

        return ZStack {
            // Opaque Sand Paper backdrop matching Android VoiceCallExpandedPage + restrained radial glow
            p.bgPaper
                .ignoresSafeArea()
                .overlay(
                    RadialGradient(
                        colors: [accentColor.opacity(glowOpacity), Color.clear],
                        center: UnitPoint(x: 0.5, y: 0.26),
                        startRadius: 20,
                        endRadius: 300
                    )
                    .ignoresSafeArea()
                )

            VStack(spacing: 0) {
                // 58pt Top Bar: [40pt chevron.down] — [40pt Status/Timer Glass Pill] — [40pt Transfer] [40pt Settings]
                HStack(spacing: 6) {
                    Button {
                        RokBotHaptics.tick()
                        withAnimation(.easeInOut(duration: 0.26)) {
                            isExpandedPage = false
                        }
                    } label: {
                        Image(systemName: "chevron.down")
                            .font(.system(size: 20, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 40, height: 40)
                            .rokBotGlassPill(in: Circle(), palette: p, scheme: scheme)
                    }
                    .buttonStyle(RokBotTactileButtonStyle())
                    .accessibilityLabel(L10n.t("收起通话弹窗", "Minimize voice call"))

                    Spacer(minLength: 6)

                    // Center 40pt glass timer & conditional status pill
                    HStack(spacing: 6) {
                        Circle()
                            .fill(callPhase == .live ? (callActivity == .agentSpeaking ? accentColor : p.success) : (callPhase == .failed ? p.danger : Color.orange))
                            .frame(width: 7, height: 7)

                        VoiceCallTimerHeadingText(engine: engine, phase: callPhase)
                            .font(.system(size: 14, weight: .semibold, design: .monospaced))
                            .monospacedDigit()
                            .foregroundStyle(p.textPrimary)

                        if (callPhase != .live || engine.isMuted) && !stateSubtitle.isEmpty {
                            Text("· \(stateSubtitle)")
                                .font(.system(size: 12.5, weight: .medium))
                                .foregroundStyle(callPhase == .failed ? p.danger : p.textSecondary)
                                .lineLimit(1)
                        }
                    }
                    .padding(.horizontal, 14)
                    .frame(height: 40)
                    .rokBotGlassPill(in: Capsule(), palette: p, scheme: scheme)

                    Spacer(minLength: 6)

                    if canTransferCall {
                        Button {
                            RokBotHaptics.tick()
                            showTransferSheet = true
                        } label: {
                            Image(systemName: "arrow.left.arrow.right")
                                .font(.system(size: 16.5, weight: .semibold))
                                .foregroundStyle(p.textPrimary)
                                .frame(width: 40, height: 40)
                                .rokBotGlassPill(in: Circle(), palette: p, scheme: scheme)
                        }
                        .buttonStyle(RokBotTactileButtonStyle())
                        .accessibilityLabel(L10n.t("转接", "Transfer"))
                    }

                    Button {
                        RokBotHaptics.tick()
                        withAnimation(.spring(response: 0.30, dampingFraction: 0.84)) {
                            showInlineOptions.toggle()
                        }
                        if showInlineOptions && engine.voiceOptions.voices.isEmpty && !isLoadingVoices {
                            Task { await loadVoiceOptions() }
                        }
                    } label: {
                        Image(systemName: showInlineOptions ? "gearshape.fill" : "gearshape")
                            .font(.system(size: 18, weight: .semibold))
                            .foregroundStyle(showInlineOptions ? p.bgPaper : p.textPrimary)
                            .frame(width: 40, height: 40)
                            .background(showInlineOptions ? p.textPrimary : Color.clear)
                            .clipShape(Circle())
                            .overlay {
                                if !showInlineOptions {
                                    Circle()
                                        .fill(Color.clear)
                                        .rokBotGlassPill(in: Circle(), palette: p, scheme: scheme)
                                        .allowsHitTesting(false)
                                }
                            }
                    }
                    .buttonStyle(RokBotTactileButtonStyle())
                    .accessibilityLabel(L10n.t("通话设置", "Call settings"))
                }
                .padding(.horizontal, 12)
                .frame(height: 58)
                .contentShape(Rectangle())
                .gesture(
                    DragGesture(minimumDistance: 16)
                        .onEnded { value in
                            if value.translation.height > 48 && abs(value.translation.height) > abs(value.translation.width) {
                                RokBotHaptics.tick()
                                withAnimation(.easeInOut(duration: 0.26)) {
                                    isExpandedPage = false
                                }
                            }
                        }
                )

                // Mic permission denied banner
                if micPermissionDenied {
                    HStack(spacing: 10) {
                        Image(systemName: "mic.slash.fill")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(p.danger)
                        Text(L10n.t("未授予麦克风权限，可点击设置授权", "Microphone permission denied. Tap Settings to allow."))
                            .font(.system(size: 12.5))
                            .foregroundStyle(p.danger)
                            .lineLimit(2)
                        Spacer(minLength: 4)
                        Button {
                            if let url = URL(string: UIApplication.openSettingsURLString) {
                                UIApplication.shared.open(url)
                            }
                        } label: {
                            Text(L10n.t("去设置", "Settings"))
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 5)
                                .background(p.danger)
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                    .background(p.danger.opacity(0.12))
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.danger.opacity(0.35), lineWidth: 1))
                    .padding(.horizontal, 16)
                    .padding(.bottom, 6)
                }

                if showInlineOptions {
                    modalVoiceOptionsCard(palette: p, compactForLightPill: true)
                        .padding(.horizontal, 16)
                        .padding(.top, 6)
                        .padding(.bottom, 8)
                        .transition(.opacity.combined(with: .move(edge: .top)))
                }

                // Adaptive Hero: 96pt -> 72pt Living Avatar + Outward Ripples + 20pt Bold Name + 18-bar Real RMS Waveform
                VStack(spacing: 8) {
                    VoiceCallFluidOrbStage(
                        agent: agent,
                        agentId: agentId,
                        session: session,
                        engine: engine,
                        phase: callPhase,
                        activity: callActivity,
                        livingState: voiceCallLivingState,
                        accentColor: accentColor,
                        palette: p,
                        compact: compactHero
                    )

                    Text(agent?.name ?? agentId)
                        .font(.system(size: 20, weight: .bold))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(1)

                    VoiceRmsWaveformView(
                        samples: engine.rmsHistory,
                        phase: callPhase,
                        activity: callActivity,
                        isMuted: engine.isMuted,
                        accentColor: accentColor,
                        palette: p
                    )

                    if callPhase == .failed {
                        VStack(spacing: 8) {
                            Text(engine.errorMessage ?? L10n.t("语音连接已断开", "Voice call disconnected"))
                                .font(.system(size: 13))
                                .foregroundStyle(p.danger)
                                .multilineTextAlignment(.center)
                                .lineLimit(2)
                            Button {
                                RokBotHaptics.tick()
                                cancelReconnectTask()
                                reconnectAttempts = 0
                                Task {
                                    await engine.startCall(
                                        agentId: agentId,
                                        voiceId: selectedVoiceId.isEmpty ? nil : selectedVoiceId,
                                        speed: selectedSpeed
                                    )
                                }
                            } label: {
                                Text(L10n.t("重新连接", "Reconnect"))
                                    .font(.system(size: 13.5, weight: .semibold))
                                    .foregroundStyle(p.bgPaper)
                                    .padding(.horizontal, 18)
                                    .frame(height: 36)
                                    .background(p.textPrimary)
                                    .clipShape(Capsule())
                            }
                            .buttonStyle(RokBotTactileButtonStyle())
                        }
                        .padding(.horizontal, 24)
                        .padding(.top, 2)
                    } else if !stateSubtitle.isEmpty {
                        Text(stateSubtitle)
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(p.textSecondary)
                            .lineLimit(1)
                    }
                }
                .padding(.top, compactHero ? 4 : 16)
                .padding(.bottom, 8)
                .animation(.easeInOut(duration: 0.30), value: compactHero)

                // Borderless Live Transcript directly on p.bgPaper with 16pt top/bottom fades
                modalRollingCaptionsPanel(palette: p, isLightCard: !isDark)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .padding(.horizontal, 16)

                if let handoffBannerMessage {
                    HStack(spacing: 8) {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(p.success)
                        Text(handoffBannerMessage)
                            .font(.system(size: 13, weight: .medium))
                            .foregroundStyle(p.textPrimary)
                        Spacer()
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .rokBotGlassPill(in: Capsule(), palette: p, scheme: scheme)
                    .padding(.horizontal, 24)
                    .padding(.bottom, 6)
                }

                // Floating green "说完" pill when keyboard composer is collapsed & speech buffered
                if !showKeyboardInput &&
                    (engine.hasUncommittedSpeech || (vadPacing == .manual && !engine.isMuted)) &&
                    callPhase == .live {
                    Button {
                        RokBotHaptics.confirm()
                        engine.commitInputAudio()
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "checkmark")
                                .font(.system(size: 12, weight: .bold))
                            Text(L10n.t("说完", "Done"))
                                .font(.system(size: 13, weight: .semibold))
                        }
                        .foregroundStyle(.white)
                        .padding(.horizontal, 16)
                        .frame(height: 34)
                        .background(p.success)
                        .clipShape(Capsule())
                        .shadow(color: p.success.opacity(0.30), radius: 8, y: 2)
                    }
                    .buttonStyle(RokBotTactileButtonStyle())
                    .padding(.bottom, 6)
                }

                // Collapsible In-Call Text Composer (hidden by default; toggled via dock "输入" button)
                if showKeyboardInput {
                    HStack(spacing: 8) {
                        TextField(
                            L10n.t("输入语音内容并发送…", "Type message to speak…"),
                            text: $liveInputText
                        )
                        .font(.system(size: 15))
                        .foregroundStyle(p.textPrimary)
                        .tint(p.textPrimary)
                        .padding(.horizontal, 16)
                        .frame(height: 44)
                        .rokBotGlassPill(in: Capsule(), palette: p, scheme: scheme)
                        .onSubmit { sendCurrentTextTurn() }

                        let hasReplyText = !liveInputText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        if hasReplyText {
                            Button {
                                RokBotHaptics.tick()
                                sendCurrentTextTurn()
                            } label: {
                                Text(L10n.t("发送", "Send"))
                                    .font(.system(size: 13.5, weight: .semibold))
                                    .foregroundStyle(p.bgPaper)
                                    .padding(.horizontal, 16)
                                    .frame(height: 42)
                                    .background(p.textPrimary)
                                    .clipShape(Capsule())
                            }
                            .buttonStyle(RokBotTactileButtonStyle())
                            .disabled(!engine.isReadyForTurns)
                        } else if callPhase == .live {
                            Button {
                                RokBotHaptics.confirm()
                                engine.commitInputAudio()
                            } label: {
                                Text(L10n.t("说完", "Done"))
                                    .font(.system(size: 13.5, weight: .semibold))
                                    .foregroundStyle(engine.hasUncommittedSpeech ? .white : p.textPrimary)
                                    .padding(.horizontal, 14)
                                    .frame(height: 42)
                                    .background(engine.hasUncommittedSpeech ? p.success : p.bgSurface2)
                                    .clipShape(Capsule())
                            }
                            .buttonStyle(RokBotTactileButtonStyle())
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.top, 6)
                    .padding(.bottom, 4)
                }

                // Bottom 4-Button Dock (Android 1:1): [Mute] [Audio Route] [Type] [Hang Up] — 54pt circles
                HStack {
                    modalDockButton(
                        icon: engine.isMuted ? "mic.slash.fill" : "mic.fill",
                        label: engine.isMuted ? L10n.t("取消静音", "Unmute") : L10n.t("静音", "Mute"),
                        active: engine.isMuted,
                        dangerActive: true,
                        palette: p
                    ) {
                        RokBotHaptics.tick()
                        engine.toggleMute()
                    }

                    Spacer()

                    modalDockButton(
                        icon: audioRouteIcon,
                        label: audioRouteLabel,
                        active: engine.outputRoute != .earpiece,
                        palette: p
                    ) {
                        RokBotHaptics.tick()
                        engine.cycleAudioRoute()
                    }

                    Spacer()

                    modalDockButton(
                        icon: "keyboard",
                        label: L10n.t("输入", "Type"),
                        active: showKeyboardInput,
                        palette: p
                    ) {
                        RokBotHaptics.tick()
                        withAnimation(.easeInOut(duration: 0.22)) {
                            showKeyboardInput.toggle()
                        }
                    }

                    Spacer()

                    VStack(spacing: 5) {
                        Button {
                            triggerHangup()
                        } label: {
                            Image(systemName: "phone.down.fill")
                                .font(.system(size: 24, weight: .semibold))
                                .foregroundStyle(.white)
                                .frame(width: 54, height: 54)
                                .background(Color(rokHex: "#EF4444"))
                                .clipShape(Circle())
                                .shadow(color: Color.black.opacity(0.18), radius: 8, y: 3)
                        }
                        .buttonStyle(RokBotTactileButtonStyle())
                        .accessibilityLabel(L10n.t("挂断", "End call"))

                        Text(L10n.t("挂断", "End"))
                            .font(.system(size: 11.5, weight: .medium))
                            .foregroundStyle(p.textSecondary)
                    }
                }
                .padding(.horizontal, 24)
                .padding(.vertical, 14)
            }
        }
    }

    private func modalDockButton(
        icon: String,
        label: String,
        active: Bool,
        dangerActive: Bool = false,
        palette p: RokBotPalette,
        action: @escaping () -> Void
    ) -> some View {
        let bg: Color = active
            ? (dangerActive ? p.danger.opacity(0.14) : p.textPrimary)
            : Color.clear
        let ink: Color = active
            ? (dangerActive ? p.danger : p.bgPaper)
            : p.textPrimary
        let strokeColor: Color = active
            ? (dangerActive ? p.danger.opacity(0.45) : p.textPrimary)
            : Color.clear

        return VStack(spacing: 5) {
            Button(action: action) {
                Image(systemName: icon)
                    .font(.system(size: 22, weight: .semibold))
                    .foregroundStyle(ink)
                    .frame(width: 54, height: 54)
                    .background {
                        if active {
                            Circle().fill(bg)
                        } else {
                            Circle().fill(Color.clear).rokBotGlassPill(in: Circle(), palette: p, scheme: scheme)
                        }
                    }
                    .overlay(Circle().stroke(strokeColor, lineWidth: active && dangerActive ? 1 : 0))
            }
            .buttonStyle(RokBotTactileButtonStyle())

            Text(label)
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(p.textSecondary)
        }
    }

    private func modalRollingCaptionsPanel(palette p: RokBotPalette, isLightCard: Bool = false) -> some View {
        let hasContent = !engine.recordedTurns.isEmpty || !engine.botTranscript.isEmpty || !engine.userTranscript.isEmpty

        return ZStack {
            if !hasContent {
                Text(L10n.t("开口说话即可开始对话", "Start speaking to talk"))
                    .font(.system(size: 13.5))
                    .foregroundStyle(p.textMuted)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)
            } else {
                ScrollViewReader { proxy in
                    ScrollView(showsIndicators: false) {
                        LazyVStack(spacing: 8) {
                            Color.clear.frame(height: 12)
                            ForEach(Array(engine.recordedTurns.enumerated()), id: \.offset) { idx, turn in
                                let isUser = turn.speaker.lowercased() == "user"
                                HStack {
                                    if isUser { Spacer(minLength: 48) }
                                    Text(turn.text)
                                        .font(.system(size: 14.5))
                                        .lineSpacing(3)
                                        .foregroundStyle(isUser ? p.userBubbleText : p.textPrimary)
                                        .padding(.horizontal, 13)
                                        .padding(.vertical, 8)
                                        .background(isUser ? p.userBubble : p.assistantBubble)
                                        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
                                        .frame(maxWidth: 280, alignment: isUser ? .trailing : .leading)
                                    if !isUser { Spacer(minLength: 48) }
                                }
                                .id("cap-\(idx)")
                            }

                            if !engine.botTranscript.isEmpty && !engine.hasRecordedCurrentBotTranscript {
                                HStack {
                                    Text(engine.botTranscript)
                                        .font(.system(size: 14.5))
                                        .lineSpacing(3)
                                        .foregroundStyle(p.textPrimary)
                                        .padding(.horizontal, 13)
                                        .padding(.vertical, 8)
                                        .background(p.assistantBubble)
                                        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
                                        .frame(maxWidth: 280, alignment: .leading)
                                    Spacer(minLength: 48)
                                }
                                .id("cap-streaming")
                            }
                            Color.clear.frame(height: 16).id("cap-bottom")
                        }
                    }
                    .onChange(of: engine.recordedTurns.count) { _, _ in
                        withAnimation(.easeOut(duration: 0.2)) {
                            proxy.scrollTo("cap-bottom", anchor: .bottom)
                        }
                    }
                    .onChange(of: engine.botTranscript) { _, _ in
                        proxy.scrollTo("cap-bottom", anchor: .bottom)
                    }
                }
            }
        }
        .overlay(alignment: .top) {
            LinearGradient(colors: [p.bgPaper, p.bgPaper.opacity(0)], startPoint: .top, endPoint: .bottom)
                .frame(height: 16)
                .allowsHitTesting(false)
        }
        .overlay(alignment: .bottom) {
            LinearGradient(colors: [p.bgPaper.opacity(0), p.bgPaper], startPoint: .top, endPoint: .bottom)
                .frame(height: 16)
                .allowsHitTesting(false)
        }
    }

    private func modalVoiceOptionsCard(palette p: RokBotPalette, compactForLightPill: Bool = false) -> some View {
        let isLightCard = compactForLightPill && scheme != .dark
        let cardBg: Color = isLightCard ? p.bgSurface2.opacity(0.92) : Color.white.opacity(0.10)
        let strokeColor: Color = isLightCard ? p.border : Color.white.opacity(0.16)

        return VStack(alignment: .leading, spacing: 10) {
            RokBotSegmentedTabs(
                options: [
                    RokBotSegmentedTabOption(value: VoiceSettingsTab.voice, label: L10n.t("音色", "Voice")),
                    RokBotSegmentedTabOption(value: VoiceSettingsTab.speed, label: L10n.t("语速", "Speed")),
                    RokBotSegmentedTabOption(value: VoiceSettingsTab.language, label: L10n.t("语言", "Language")),
                ],
                selection: $settingsTab,
                accentColor: accentColor,
                isCompact: true
            )

            ScrollView(showsIndicators: false) {
                switch settingsTab {
                case .voice:
                    VStack(alignment: .leading, spacing: 6) {
                        if isLoadingVoices {
                            HStack(spacing: 6) {
                                ProgressView().scaleEffect(0.7)
                                Text(L10n.t("正在加载音色…", "Loading voices…"))
                                    .font(.system(size: 12))
                                    .foregroundStyle(p.textSecondary)
                            }
                        }
                        VoiceChipFlowLayout(spacing: 6, rowSpacing: 6) {
                            voicePill(id: "", name: L10n.t("自动（按 Bot 匹配）", "Auto (match Bot)"), palette: p)
                            ForEach(mergedVoices, id: \.id) { voice in
                                voicePill(id: voice.id, name: voice.name, palette: p)
                            }
                        }
                    }
                case .speed:
                    VoiceChipFlowLayout(spacing: 6, rowSpacing: 6) {
                        ForEach(iosVoiceSpeedPresets, id: \.self) { preset in
                            let selected = abs(selectedSpeed - preset) < 0.04
                            Button {
                                RokBotHaptics.tick()
                                selectedSpeed = preset
                                persistVoicePreference()
                            } label: {
                                Text(formatSpeedLabel(preset))
                                    .font(.system(size: 12.5, weight: selected ? .semibold : .regular, design: .monospaced))
                                    .foregroundStyle(selected ? accentColor : p.textPrimary)
                                    .padding(.horizontal, 12)
                                    .frame(height: 30)
                                    .background(selected ? accentColor.opacity(0.16) : p.bgSurface2)
                                    .clipShape(Capsule())
                                    .overlay(Capsule().stroke(selected ? accentColor : p.border, lineWidth: selected ? 1.5 : 1))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                case .language:
                    VStack(alignment: .leading, spacing: 8) {
                        VoiceChipFlowLayout(spacing: 6, rowSpacing: 6) {
                            ForEach(iosVoiceLanguages) { langItem in
                                let selected = selectedLanguage == langItem.id
                                Button {
                                    RokBotHaptics.tick()
                                    selectedLanguage = langItem.id
                                    UserDefaults.standard.set(langItem.id, forKey: "rokbot.voiceLang.\(agentId)")
                                    engine.updateLanguage(langItem.id)
                                } label: {
                                    Text(L10n.t(langItem.zh, langItem.en))
                                        .font(.system(size: 12.5, weight: selected ? .semibold : .regular))
                                        .foregroundStyle(selected ? accentColor : p.textPrimary)
                                        .padding(.horizontal, 11)
                                        .frame(height: 30)
                                        .background(selected ? accentColor.opacity(0.16) : p.bgSurface2)
                                        .clipShape(Capsule())
                                        .overlay(Capsule().stroke(selected ? accentColor : p.border, lineWidth: selected ? 1.5 : 1))
                                }
                                .buttonStyle(.plain)
                            }
                        }

                        VStack(alignment: .leading, spacing: 6) {
                            Text(L10n.t("断句节奏", "Turn pacing"))
                                .font(.system(size: 11.5))
                                .foregroundStyle(p.textSecondary)
                            VoiceChipFlowLayout(spacing: 6, rowSpacing: 6) {
                                ForEach(VoiceVadPacing.allCases, id: \.rawValue) { pacing in
                                    let selected = vadPacing == pacing
                                    Button {
                                        RokBotHaptics.tick()
                                        vadPacing = pacing
                                        UserDefaults.standard.set(pacing.rawValue, forKey: "rokbot.voiceVadPacing.\(agentId)")
                                        engine.setVADPacing(pacing)
                                        preferenceFeedback = L10n.t("已切换断句节奏", "Turn pacing updated")
                                    } label: {
                                        Text(vadPacingLabel(pacing))
                                            .font(.system(size: 12.5, weight: selected ? .semibold : .regular))
                                            .foregroundStyle(selected ? accentColor : p.textPrimary)
                                            .padding(.horizontal, 11)
                                            .frame(height: 30)
                                            .background(selected ? accentColor.opacity(0.16) : p.bgSurface2)
                                            .clipShape(Capsule())
                                            .overlay(Capsule().stroke(selected ? accentColor : p.border, lineWidth: selected ? 1.5 : 1))
                                    }
                                    .buttonStyle(.plain)
                                }
                            }
                        }
                    }
                }
            }
            .frame(maxHeight: compactForLightPill ? 130 : 155)

            Text(preferenceFeedback ?? L10n.t("设置按 Bot 保存，实时通话中立即生效。", "Saved per Bot. Updates active call live."))
                .font(.system(size: 11))
                .foregroundStyle(preferenceFeedback != nil ? accentColor : p.textMuted)
        }
        .padding(12)
        .background(cardBg)
        .clipShape(RoundedRectangle(cornerRadius: 18, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 18, style: .continuous)
                .stroke(strokeColor, lineWidth: 0.8)
        )
    }

    private func voicePill(id: String, name: String, palette p: RokBotPalette) -> some View {
        let selected = selectedVoiceId == id
        return Button {
            RokBotHaptics.tick()
            selectedVoiceId = id
            persistVoicePreference()
        } label: {
            Text(name)
                .font(.system(size: 12, weight: selected ? .semibold : .regular))
                .foregroundStyle(selected ? accentColor : p.textPrimary)
                .padding(.horizontal, 11)
                .frame(height: 28)
                .background(selected ? accentColor.opacity(0.10) : p.bgCard)
                .clipShape(Capsule())
                .overlay(
                    Capsule().stroke(
                        selected ? accentColor : p.border,
                        lineWidth: selected ? 1.5 : 1
                    )
                )
        }
        .buttonStyle(.plain)
    }

    private func formatSpeedLabel(_ speed: Double) -> String {
        if abs(speed - 1.0) < 0.01 { return "1×" }
        if abs(speed - 2.0) < 0.01 { return "2×" }
        let rounded = (speed * 100.0).rounded()
        return Int(rounded) % 10 == 0 ? String(format: "%.1f×", speed) : String(format: "%.2f×", speed)
    }

    private func snapSpeed(_ raw: Double) -> Double {
        let clamped = min(max(raw, 0.5), 2.0)
        return (clamped * 100.0).rounded() / 100.0
    }

    private func vadPacingLabel(_ pacing: VoiceVadPacing) -> String {
        switch pacing {
        case .fast: return L10n.t("快 0.9s", "Fast 0.9s")
        case .normal: return L10n.t("标准 1.5s", "Standard 1.5s")
        case .long: return L10n.t("长句 2.4s", "Long 2.4s")
        case .manual: return L10n.t("手动发送", "Manual")
        }
    }

    private func persistVoicePreference() {
        let vid = selectedVoiceId.isEmpty ? nil : selectedVoiceId
        let spd = snapSpeed(selectedSpeed)
        Task {
            let res = await engine.saveVoicePreference(agentId: agentId, voiceId: vid, speed: spd)
            if res?.applied == true {
                preferenceFeedback = L10n.t("已应用，将从下一句回复开始生效。", "Applied. Takes effect on the next reply.")
            } else {
                preferenceFeedback = L10n.t("已保存，下次通话生效。", "Saved. Takes effect on the next call.")
            }
        }
    }

    private func loadVoiceOptions() async {
        isLoadingVoices = true
        defer { isLoadingVoices = false }
        await engine.loadVoiceOptions()
    }

    private var timerOrStateHeading: String {
        switch callPhase {
        case .connecting:
            return L10n.t("连接中", "Connecting")
        case .reconnecting:
            return L10n.t("重连中", "Reconnecting")
        case .failed:
            return L10n.t("失败", "Error")
        case .ending:
            return L10n.t("已结束", "Ended")
        case .live:
            let m = engine.durationSeconds / 60
            let s = engine.durationSeconds % 60
            return String(format: "%02d:%02d", m, s)
        }
    }

    private var stateSubtitle: String {
        if let err = engine.errorMessage, !err.isEmpty, callPhase == .failed { return err }
        switch callPhase {
        case .connecting:
            return L10n.t("连接中", "Connecting")
        case .reconnecting:
            return L10n.t("正在恢复语音…", "Restoring audio…")
        case .ending:
            return L10n.t("通话结束", "Call ended")
        case .failed:
            return L10n.t("连接异常", "Connection error")
        case .live:
            if engine.isMuted {
                return L10n.t("已静音", "Muted")
            }
            if isSimulator {
                return L10n.t("文本语音", "Text voice")
            }
            // Do not display "正在识别与思考" / "正在思考" / "正在回复" text — rely on the top Bot living shape.
            return ""
        }
    }

    private func stateColor(palette p: RokBotPalette) -> Color {
        switch callPhase {
        case .failed: return p.danger
        case .reconnecting: return Color.orange
        default:
            switch callActivity {
            case .agentSpeaking: return accentColor
            case .callerSpeaking: return p.success
            default: return p.textSecondary
            }
        }
    }
}

private struct VoiceChipFlowLayout: Layout {
    var spacing: CGFloat = 6
    var rowSpacing: CGFloat = 6

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let rawWidth = proposal.width ?? 320
        let maxWidth = rawWidth.isFinite ? rawWidth : 320
        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var usedWidth: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > 0 && x + size.width > maxWidth {
                x = 0
                y += rowHeight + rowSpacing
                rowHeight = 0
            }
            x += size.width
            usedWidth = max(usedWidth, x)
            x += spacing
            rowHeight = max(rowHeight, size.height)
        }
        return CGSize(width: proposal.width ?? usedWidth, height: y + rowHeight)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var x = bounds.minX
        var y = bounds.minY
        var rowHeight: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(.unspecified)
            if x > bounds.minX && x + size.width > bounds.maxX {
                x = bounds.minX
                y += rowHeight + rowSpacing
                rowHeight = 0
            }
            subview.place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
            x += size.width + spacing
            rowHeight = max(rowHeight, size.height)
        }
    }
}

private struct VoiceCallTimerHeadingText: View {
    let engine: VoiceCallEngine
    let phase: VoiceCallPhase

    var body: some View {
        Text(voiceCallPhaseHeading(phase: phase, durationSeconds: engine.durationSeconds))
    }
}

private struct VoiceCallTimerSubtitleRow: View {
    let engine: VoiceCallEngine
    let phase: VoiceCallPhase
    let subtitle: String
    let color: Color

    var body: some View {
        Text("\(voiceCallPhaseHeading(phase: phase, durationSeconds: engine.durationSeconds)) · \(subtitle)")
            .font(.system(size: 11, weight: .medium))
            .monospacedDigit()
            .foregroundStyle(color)
            .lineLimit(1)
    }
}

private func voiceCallPhaseHeading(phase: VoiceCallPhase, durationSeconds: Int) -> String {
    switch phase {
    case .connecting:
        return L10n.t("连接中", "Connecting")
    case .reconnecting:
        return L10n.t("重连中", "Reconnecting")
    case .failed:
        return L10n.t("失败", "Error")
    case .ending:
        return L10n.t("已结束", "Ended")
    case .live:
        let m = durationSeconds / 60
        let s = durationSeconds % 60
        return String(format: "%02d:%02d", m, s)
    }
}

private struct VoiceRmsWaveformView: View {
    let samples: [Float]
    let phase: VoiceCallPhase
    let activity: VoiceCallActivity
    let isMuted: Bool
    let accentColor: Color
    let palette: RokBotPalette

    var body: some View {
        let fill: Color = {
            if phase == .failed { return palette.danger }
            if phase == .reconnecting { return Color.orange }
            if isMuted && activity != .agentSpeaking { return palette.textMuted.opacity(0.45) }
            switch activity {
            case .agentSpeaking: return accentColor
            case .callerSpeaking: return palette.success
            default: return accentColor.opacity(0.60)
            }
        }()
        HStack(alignment: .center, spacing: 3) {
            ForEach(0..<18, id: \.self) { idx in
                let raw = samples.indices.contains(idx) ? samples[idx] : 0
                let active = phase == .live && !(isMuted && activity != .agentSpeaking)
                let h: CGFloat = active ? CGFloat(4.0 + 22.0 * min(1.0, max(0.0, Double(raw)))) : 4.0
                Capsule()
                    .fill(fill.opacity(active && raw > 0.02 ? 0.95 : 0.35))
                    .frame(width: 3.5, height: h)
            }
        }
        .frame(width: 122, height: 28)
        .animation(.linear(duration: 0.06), value: samples)
    }
}

private struct VoiceCallFluidOrbRingsLayer: View {
    let engine: VoiceCallEngine
    let phase: VoiceCallPhase
    let activity: VoiceCallActivity
    let ringColor: Color
    var compact: Bool = false

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let baseD: CGFloat = compact ? 72 : 96
        let maxD: CGFloat = compact ? 128 : 164
        let duration: Double = (activity == .agentSpeaking || activity == .callerSpeaking) ? 1.3 : 2.6
        TimelineView(.animation(minimumInterval: 1.0 / 30.0, paused: reduceMotion || scenePhase != .active || phase == .ending || phase == .failed)) { timeline in
            let t = reduceMotion ? 0.0 : timeline.date.timeIntervalSinceReferenceDate
            ZStack {
                ForEach(0..<3, id: \.self) { idx in
                    let p = CGFloat(((t / duration) + Double(idx) / 3.0).truncatingRemainder(dividingBy: 1.0))
                    let d = baseD + (maxD - baseD) * p
                    let lineW: CGFloat = idx == 0 ? 1.6 : (idx == 1 ? 1.35 : 1.1)
                    Circle()
                        .stroke(ringColor.opacity(Double(1.0 - p) * 0.42), lineWidth: lineW)
                        .frame(width: d, height: d)
                }
            }
        }
    }
}

private struct VoiceCallFluidOrbScaleHost<Content: View>: View {
    let engine: VoiceCallEngine
    let activity: VoiceCallActivity
    let ringColor: Color
    var avatarSize: CGFloat = 96
    @ViewBuilder let content: () -> Content

    var body: some View {
        let energy = CGFloat(min(1.0, max(0.0, max(engine.inputLevel, engine.outputLevel))))
        let orbScale: CGFloat = 1.0 + energy * 0.06 + (activity == .agentSpeaking ? 0.025 : 0.0)
        content()
            .frame(width: avatarSize, height: avatarSize)
            .scaleEffect(orbScale)
            .animation(.easeOut(duration: 0.14), value: orbScale)
    }
}

private struct VoiceCallFluidOrbStage: View {
    let agent: AgentSummary?
    let agentId: String
    let session: AppSessionViewModel
    let engine: VoiceCallEngine
    let phase: VoiceCallPhase
    let activity: VoiceCallActivity
    var livingState: BotLivingState = .idle
    let accentColor: Color
    let palette: RokBotPalette
    var compact: Bool = false

    private var ringColor: Color {
        if phase == .failed { return palette.danger }
        if phase == .reconnecting { return Color.orange }
        switch activity {
        case .agentSpeaking: return accentColor
        case .callerSpeaking: return palette.success
        case .agentThinking: return accentColor.opacity(0.85)
        case .quiet: return accentColor.opacity(0.65)
        }
    }

    var body: some View {
        let color = ringColor
        let avatarSize: CGFloat = compact ? 72 : 96
        let stageSize: CGFloat = compact ? 128 : 164
        ZStack {
            VoiceCallFluidOrbRingsLayer(
                engine: engine,
                phase: phase,
                activity: activity,
                ringColor: color,
                compact: compact
            )

            VoiceCallFluidOrbScaleHost(engine: engine, activity: activity, ringColor: color, avatarSize: avatarSize) {
                if let agent {
                    AgentAvatarView(
                        agent: agent,
                        members: session.home.memberAvatars(for: agent),
                        size: avatarSize,
                        showRunningDot: phase == .live,
                        globalStyle: session.globalAvatarStyle,
                        http: session.http,
                        livingState: livingState
                    )
                } else {
                    RokBotLivingAvatar(
                        style: .orb,
                        seed: agentId,
                        name: agentId,
                        size: avatarSize,
                        isActive: activity == .agentSpeaking || activity == .agentThinking,
                        livingState: livingState
                    )
                }
            }
        }
        .frame(width: stageSize, height: stageSize)
    }
}

private struct VoiceCallAvatarPulse: View {
    let agent: AgentSummary?
    let agentId: String
    let session: AppSessionViewModel
    let engine: VoiceCallEngine

    var body: some View {
        let pulseScale: CGFloat = 1.0 + CGFloat(max(engine.inputLevel, engine.outputLevel)) * 0.08 + (engine.state == .botSpeaking ? 0.04 : 0)
        ZStack {
            if let agent {
                AgentAvatarView(
                    agent: agent,
                    members: session.home.memberAvatars(for: agent),
                    size: 38,
                    showRunningDot: engine.isReadyForTurns,
                    globalStyle: session.globalAvatarStyle,
                    http: session.http
                )
            } else {
                RokBotLivingAvatar(
                    style: session.globalAvatarStyle,
                    seed: agentId,
                    name: agentId,
                    size: 38,
                    isActive: engine.state == .botSpeaking
                )
            }
        }
        .scaleEffect(pulseScale)
        .animation(.easeOut(duration: 0.12), value: pulseScale)
    }
}

private struct VoiceCallDottedWaveform: View {
    let engine: VoiceCallEngine
    let phase: VoiceCallPhase
    let activity: VoiceCallActivity
    let isMuted: Bool
    let accentColor: Color
    let palette: RokBotPalette
    var dotCount: Int = 12

    private func dotColor(effectiveActivity: VoiceCallActivity) -> Color {
        if phase == .failed { return palette.danger }
        if phase == .reconnecting { return Color.orange }
        if isMuted && effectiveActivity != .agentSpeaking { return palette.textMuted.opacity(0.45) }
        switch effectiveActivity {
        case .agentSpeaking: return accentColor
        case .callerSpeaking: return palette.success
        case .agentThinking: return accentColor.opacity(0.78)
        case .quiet: return phase == .live ? accentColor.opacity(0.55) : palette.textMuted.opacity(0.5)
        }
    }

    private func dotHeight(index: Int, time t: TimeInterval, level: Float, bins: [Float], effectiveActivity: VoiceCallActivity) -> CGFloat {
        if phase == .failed || (isMuted && effectiveActivity != .agentSpeaking) {
            return 3.5
        }
        let wave: Double = (sin(t * 5.2 + Double(index) * 0.65) + 1.0) * 0.5
        switch effectiveActivity {
        case .agentSpeaking:
            // Drive waveform bars directly from real PCM speaker RMS bins + overall output level.
            let binVal: Float = bins.indices.contains(index) ? bins[index] : level
            let energy = Double(max(binVal, level * 0.6))
            if energy > 0.02 {
                return CGFloat(3.5 + 8.5 * min(1.0, energy))
            }
            return CGFloat(3.5 + 3.0 * wave)
        case .callerSpeaking:
            let energy: Double = max(Double(level), 0.35)
            let amp: Double = 0.4 + 0.6 * wave
            return CGFloat(3.5 + 6.0 * energy * amp)
        case .agentThinking:
            return CGFloat(3.2 + 3.6 * wave)
        case .quiet:
            let scale: Double = phase == .live ? 1.6 : 2.4
            return CGFloat(3.2 + scale * wave)
        }
    }

    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        let level = max(engine.inputLevel, engine.outputLevel)
        let bins = engine.speakerWaveformBins
        let effectiveActivity: VoiceCallActivity = (activity == .quiet && !isMuted && engine.inputLevel > 0.20) ? .callerSpeaking : activity
        TimelineView(.animation(minimumInterval: 0.09, paused: scenePhase != .active || phase == .failed || phase == .ending)) { timeline in
            let t = timeline.date.timeIntervalSinceReferenceDate
            let fill = dotColor(effectiveActivity: effectiveActivity)

            HStack(spacing: 3.5) {
                ForEach(0..<dotCount, id: \.self) { idx in
                    Capsule()
                        .fill(fill)
                        .frame(width: 3.5, height: dotHeight(index: idx, time: t, level: level, bins: bins, effectiveActivity: effectiveActivity))
                }
            }
            .frame(height: 12)
        }
    }
}

// MARK: - Green Pulsing Minimized Call Pill (Home / Settings / Chat Header)

struct HiddenCallButton: View {
    let durationSeconds: Int
    var compact: Bool = false
    var agent: AgentSummary? = nil
    var avatarStyle: BotAvatarStyle = .orb
    var isMuted: Bool = false
    var callState: VoiceCallState = .listening
    var http: RokBotHTTPClient? = nil
    let onTap: () -> Void

    private var formattedDuration: String {
        if (callState == .idle || callState == .connecting) && durationSeconds <= 0 {
            return "…"
        }
        let m = max(0, durationSeconds) / 60
        let s = max(0, durationSeconds) % 60
        return String(format: "%02d:%02d", m, s)
    }

    var body: some View {
        let bg: Color = callState == .error
            ? Color(rokHex: "#DC2626")
            : Color(rokHex: "#16A34A")
        let border: Color = callState == .error
            ? Color(rokHex: "#F87171")
            : Color(rokHex: "#4ADE80")

        Button {
            RokBotHaptics.tick()
            onTap()
        } label: {
            HStack(spacing: 5) {
                if let agent {
                    if let http {
                        AgentAvatarView(
                            agent: agent,
                            members: [],
                            size: 20,
                            showRunningDot: false,
                            globalStyle: avatarStyle,
                            http: http
                        )
                    } else {
                        RokBotLivingAvatar(
                            style: agent.explicitAvatarStyle ?? avatarStyle,
                            seed: agent.id,
                            name: agent.name,
                            shape: agent.avatarShape ?? "blob",
                            accentHex: agent.avatarColor,
                            size: 20,
                            isActive: true
                        )
                    }
                }

                Image(systemName: isMuted ? "mic.slash.fill" : "phone.fill")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(.white)

                Text(formattedDuration)
                    .font(.system(size: 13, weight: .semibold, design: .monospaced))
                    .monospacedDigit()
                    .foregroundStyle(.white)
            }
            .padding(.leading, agent != nil ? 7 : 11)
            .padding(.trailing, 11)
            .frame(height: 40)
            .background(bg)
            .clipShape(Capsule())
            .overlay(Capsule().stroke(border.opacity(0.65), lineWidth: 1))
            .shadow(color: bg.opacity(0.32), radius: 8, y: 3)
        }
        .buttonStyle(RokBotTactileButtonStyle())
        .accessibilityLabel(L10n.t("返回语音通话 \(formattedDuration)", "Return to voice call \(formattedDuration)"))
    }
}

// MARK: - Post-Call Feedback Sheet (Rating + Comment + Submit)

struct VoiceCallFeedbackSheet: View {
    let agentId: String
    let receipt: VoiceCallReceipt?
    let session: AppSessionViewModel
    let onDismissed: () -> Void

    @Environment(\.colorScheme) private var scheme
    @State private var selectedRating: String? = nil
    @State private var commentText: String = ""
    @State private var isSubmitting = false

    private let issueTags: [(zh: String, en: String)] = [
        ("回音/杂音", "Echo / noise"),
        ("延迟较高", "High latency"),
        ("识别不准", "Transcription"),
        ("意外断线", "Dropped"),
    ]

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let canSubmit = (selectedRating != nil || !commentText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty) && !isSubmitting

        VStack(alignment: .leading, spacing: 14) {
            VStack(spacing: 4) {
                Text(L10n.t("通话已结束 · 音质如何？", "Call ended · How was the audio?"))
                    .font(.system(size: 16.5, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
                if let receipt {
                    Text(L10n.t("通话时长 \(formatVoiceCallDuration(receipt.durationMs))", "Duration \(formatVoiceCallDuration(receipt.durationMs))"))
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.textSecondary)
                }
            }
            .frame(maxWidth: .infinity)

            HStack(spacing: 12) {
                ratingChip(
                    id: "great",
                    title: L10n.t("清晰流畅", "Great"),
                    icon: "hand.thumbsup.fill",
                    palette: p
                )
                ratingChip(
                    id: "issues",
                    title: L10n.t("有待改进", "Issues"),
                    icon: "hand.thumbsdown.fill",
                    palette: p
                )
            }
            .frame(maxWidth: .infinity)

            if selectedRating == "issues" {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(issueTags, id: \.en) { tag in
                            let label = L10n.t(tag.zh, tag.en)
                            let active = commentText.contains(label)
                            Button {
                                RokBotHaptics.tick()
                                if active {
                                    commentText = commentText.replacingOccurrences(of: label, with: "").trimmingCharacters(in: .whitespacesAndNewlines)
                                } else {
                                    commentText = commentText.isEmpty ? label : "\(commentText); \(label)"
                                }
                            } label: {
                                Text(label)
                                    .font(.system(size: 12, weight: active ? .semibold : .regular))
                                    .foregroundStyle(active ? p.danger : p.textSecondary)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .background(active ? p.danger.opacity(0.12) : p.bgCard)
                                    .clipShape(Capsule())
                                    .overlay(Capsule().stroke(active ? p.danger : p.border, lineWidth: 1))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }

            TextField(L10n.t("补充说明（可选）", "Add a comment (optional)…"), text: $commentText, axis: .vertical)
                .lineLimit(1...3)
                .font(.system(size: 14))
                .padding(.horizontal, 12)
                .padding(.vertical, 9)
                .background(p.bgCard)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.border, lineWidth: RokBotSize.border))

            HStack(spacing: 12) {
                Button {
                    onDismissed()
                } label: {
                    Text(L10n.t("跳过", "Skip"))
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(p.textMuted)
                        .frame(maxWidth: .infinity)
                        .frame(height: 42)
                        .background(p.bgSurface2)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)

                Button {
                    submitFeedback()
                } label: {
                    HStack(spacing: 6) {
                        if isSubmitting {
                            ProgressView().scaleEffect(0.75).tint(p.accentText)
                        }
                        Text(L10n.t("提交反馈", "Submit"))
                            .font(.system(size: 14, weight: .semibold))
                    }
                    .foregroundStyle(p.accentText)
                    .frame(maxWidth: .infinity)
                    .frame(height: 42)
                    .background(canSubmit ? p.accent : p.textMuted.opacity(0.35))
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(!canSubmit)
            }
        }
        .padding(18)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(p.bgHeader.ignoresSafeArea())
    }

    private func ratingChip(id: String, title: String, icon: String, palette p: RokBotPalette) -> some View {
        let selected = selectedRating == id
        let activeColor: Color = id == "great" ? p.success : p.danger
        return Button {
            RokBotHaptics.tick()
            selectedRating = id
        } label: {
            Label(title, systemImage: icon)
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(selected ? activeColor : p.textPrimary)
                .padding(.horizontal, 18)
                .padding(.vertical, 10)
                .background(selected ? activeColor.opacity(0.14) : p.bgCard)
                .clipShape(Capsule())
                .overlay(Capsule().stroke(selected ? activeColor : p.border, lineWidth: selected ? 1.5 : RokBotSize.border))
        }
        .buttonStyle(.plain)
    }

    private func submitFeedback() {
        isSubmitting = true
        let rating = selectedRating ?? "comment"
        let comment = commentText.trimmingCharacters(in: .whitespacesAndNewlines)
        let callId = receipt?.callId
        Task {
            try? await session.http.submitVoiceCallFeedback(
                agentId: agentId,
                callId: callId,
                rating: rating,
                comment: comment.isEmpty ? nil : comment
            )
            await MainActor.run {
                isSubmitting = false
                RokBotHaptics.confirm()
                session.showToast(rating == "issues" ? L10n.t("已记录问题反馈", "Feedback noted") : L10n.t("感谢反馈", "Thanks for your feedback"))
                onDismissed()
            }
        }
    }
}

// MARK: - In-Transcript Voice Call Receipt Card

struct VoiceCallReceiptCard: View {
    let receipt: VoiceCallReceipt
    let onOpenSheet: () -> Void

    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let connected = receipt.durationMs > 0
        let clockLabel = formatVoiceCallDurationClock(receipt.durationMs)

        HStack {
            Spacer(minLength: 0)
            Button {
                RokBotHaptics.lightClick()
                onOpenSheet()
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "waveform")
                        .font(.system(size: 13.5, weight: .regular))
                        .foregroundStyle(p.textSecondary)
                    if connected {
                        Text(L10n.t("语音通话", "Voice chat"))
                            .font(.system(size: 13.5, weight: .regular))
                            .foregroundStyle(p.textSecondary)
                            .lineLimit(1)
                        Text("· \(clockLabel)")
                            .font(.system(size: 13.5, weight: .regular))
                            .monospacedDigit()
                            .foregroundStyle(p.textMuted)
                            .lineLimit(1)
                    } else {
                        Text(L10n.t("语音通话未接通", "Voice chat failed"))
                            .font(.system(size: 13.5, weight: .regular))
                            .foregroundStyle(p.textSecondary)
                            .lineLimit(1)
                    }
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 5)
                .frame(maxWidth: 320)
            }
            .buttonStyle(VoiceCallReceiptPressStyle(pressedBackground: p.bgSurface2.opacity(0.72)))
            Spacer(minLength: 0)
        }
    }
}

private struct VoiceCallReceiptPressStyle: ButtonStyle {
    let pressedBackground: Color

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                RoundedRectangle(cornerRadius: 12, style: .continuous)
                    .fill(configuration.isPressed ? pressedBackground : Color.clear)
            )
            .opacity(configuration.isPressed ? 0.70 : 1.0)
    }
}

// MARK: - Voice Call Transcript & Per-Turn Audio Replay Sheet

private enum VoiceTurnReplayState {
    case idle
    case loading
    case playing
    case error
}

@MainActor
private final class VoiceReplayController: NSObject, ObservableObject, AVAudioPlayerDelegate {
    @Published var activeTurnIdx: Int = -1
    @Published var activeState: VoiceTurnReplayState = .idle
    @Published var errorTurnIdx: Int = -1
    @Published var playingFullCall: Bool = false
    @Published var playbackSpeed: Double = 1.0 {
        didSet {
            if let p = player, p.isPlaying {
                p.rate = Float(playbackSpeed)
            }
            if let sp = streamPlayer, activeState == .playing {
                sp.rate = Float(playbackSpeed)
            }
        }
    }

    private var requestSeq: Int = 0
    private var player: AVAudioPlayer?
    private var streamPlayer: AVPlayer?
    private var streamEndObserver: NSObjectProtocol?
    private var streamFailObserver: NSObjectProtocol?
    private var playTask: Task<Void, Never>?
    private let audioSessionCoordinator = VoiceReplayAudioSessionCoordinator()
    private var currentTurns: [VoiceCallTurn] = []
    private var currentAgentId: String = ""
    private var currentCallId: String?
    private var currentSession: AppSessionViewModel?
    private var currentVoiceId: String?
    private var currentSpeed: Double?

    private func clearStreamPlayer() {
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
    }

    func stop(resetFullCall: Bool = true) {
        requestSeq += 1
        playTask?.cancel()
        playTask = nil
        clearStreamPlayer()
        player?.delegate = nil
        player?.stop()
        player = nil
        activeTurnIdx = -1
        activeState = .idle
        if resetFullCall {
            playingFullCall = false
            audioSessionCoordinator.deactivateIfActive()
        }
    }

    private func advanceAfterTurnFinished(finishedIdx: Int, seq: Int) {
        guard requestSeq == seq else { return }
        if playingFullCall,
           let session = currentSession,
           finishedIdx >= 0,
           finishedIdx + 1 < currentTurns.count {
            let nextReceipt = VoiceCallReceipt(
                entryId: currentCallId ?? "",
                callId: currentCallId ?? "",
                durationMs: 0,
                startedAtMs: 0,
                endedAtMs: 0,
                turns: currentTurns
            )
            playTurn(
                idx: finishedIdx + 1,
                sequential: true,
                agentId: currentAgentId,
                receipt: nextReceipt,
                session: session,
                voiceId: currentVoiceId,
                speed: currentSpeed
            )
        } else {
            activeTurnIdx = -1
            activeState = .idle
            playingFullCall = false
            audioSessionCoordinator.deactivateIfActive()
        }
    }

    func playTurn(
        idx: Int,
        sequential: Bool,
        agentId: String,
        receipt: VoiceCallReceipt,
        session: AppSessionViewModel,
        voiceId: String?,
        speed: Double?
    ) {
        currentTurns = receipt.turns
        currentAgentId = agentId
        currentCallId = receipt.callId.isEmpty ? nil : receipt.callId
        currentSession = session
        currentVoiceId = voiceId
        currentSpeed = speed

        guard receipt.turns.indices.contains(idx) else {
            stop(resetFullCall: true)
            return
        }
        let turn = receipt.turns[idx]
        let trimmed = turn.text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            if sequential && idx + 1 < receipt.turns.count {
                playTurn(idx: idx + 1, sequential: true, agentId: agentId, receipt: receipt, session: session, voiceId: voiceId, speed: speed)
            } else {
                stop(resetFullCall: true)
            }
            return
        }

        if !sequential && activeTurnIdx == idx && (activeState == .playing || activeState == .loading) {
            stop(resetFullCall: true)
            return
        }

        stop(resetFullCall: !sequential)
        playingFullCall = sequential
        let seq = requestSeq
        activeTurnIdx = idx
        activeState = .loading
        if errorTurnIdx == idx { errorTurnIdx = -1 }

        playTask = Task { [weak self] in
            guard let self else { return }
            do {
                let speaker = turn.speaker.lowercased() == "user" ? "user" : "assistant"
                let callIdOpt = receipt.callId.isEmpty ? nil : receipt.callId
                if let stream = try await session.http.createVoiceReplayStream(
                    agentId: agentId,
                    speaker: speaker,
                    text: trimmed,
                    voiceId: voiceId,
                    speed: speed,
                    callId: callIdOpt
                ) {
                    guard !Task.isCancelled, self.requestSeq == seq else { return }
                    guard await self.audioSessionCoordinator.activateForReplay(),
                          !Task.isCancelled,
                          self.requestSeq == seq else {
                        return
                    }
                    let item = AVPlayerItem(url: stream.url)
                    let avPlayer = AVPlayer(playerItem: item)
                    self.streamEndObserver = NotificationCenter.default.addObserver(
                        forName: .AVPlayerItemDidPlayToEndTime,
                        object: item,
                        queue: .main
                    ) { [weak self] _ in
                        Task { @MainActor [weak self] in
                            guard let self, self.requestSeq == seq, self.streamPlayer === avPlayer else { return }
                            self.clearStreamPlayer()
                            self.advanceAfterTurnFinished(finishedIdx: idx, seq: seq)
                        }
                    }
                    self.streamFailObserver = NotificationCenter.default.addObserver(
                        forName: .AVPlayerItemFailedToPlayToEndTime,
                        object: item,
                        queue: .main
                    ) { [weak self] _ in
                        Task { @MainActor [weak self] in
                            guard let self, self.requestSeq == seq, self.streamPlayer === avPlayer else { return }
                            self.clearStreamPlayer()
                            self.errorTurnIdx = idx
                            self.activeTurnIdx = -1
                            self.activeState = .idle
                            RokBotHaptics.reject()
                            session.showToast(L10n.t("语音回放失败", "Replay playback failed"))
                            if self.playingFullCall && idx + 1 < receipt.turns.count {
                                try? await Task.sleep(nanoseconds: 350_000_000)
                                if self.requestSeq == seq && self.playingFullCall {
                                    self.playTurn(idx: idx + 1, sequential: true, agentId: agentId, receipt: receipt, session: session, voiceId: voiceId, speed: speed)
                                } else if self.requestSeq == seq {
                                    self.audioSessionCoordinator.deactivateIfActive()
                                }
                            } else {
                                self.playingFullCall = false
                                self.audioSessionCoordinator.deactivateIfActive()
                            }
                            Task { @MainActor [weak self] in
                                try? await Task.sleep(nanoseconds: 3_000_000_000)
                                if self?.errorTurnIdx == idx {
                                    self?.errorTurnIdx = -1
                                }
                            }
                        }
                    }
                    self.streamPlayer = avPlayer
                    self.activeState = .playing
                    avPlayer.playImmediately(atRate: Float(self.playbackSpeed))
                    return
                }

                let resp = try await session.http.replayVoiceTurn(
                    agentId: agentId,
                    speaker: speaker,
                    text: trimmed,
                    voiceId: voiceId,
                    speed: speed,
                    callId: callIdOpt
                )
                guard !Task.isCancelled, self.requestSeq == seq else { return }
                var audioData: Data? = resp.resolvedAudioBase64.flatMap { Data(base64Encoded: $0) }
                let mimeLower = resp.mimeType.lowercased()

                // Prefer real rokbot-tts MP3 synthesis for assistant turns if replay returned fallback WAV
                if speaker == "assistant" && !mimeLower.contains("mpeg") && !mimeLower.contains("mp3") {
                    if let (speechData, speechMime) = try? await session.http.synthesizeSpeech(
                        text: trimmed,
                        agentId: agentId,
                        voiceId: voiceId
                    ), !speechData.isEmpty, speechMime.lowercased().contains("mpeg") || speechMime.lowercased().contains("mp3") {
                        audioData = speechData
                    }
                }
                guard !Task.isCancelled, self.requestSeq == seq else { return }
                guard let data = audioData, !data.isEmpty else {
                    throw RokBotError.invalidResponse(L10n.t("音频内容为空", "Empty replay audio"))
                }

                guard await self.audioSessionCoordinator.activateForReplay(),
                      !Task.isCancelled,
                      self.requestSeq == seq else {
                    return
                }
                let audioPlayer = try AVAudioPlayer(data: data)
                guard self.requestSeq == seq else { return }
                audioPlayer.delegate = self
                audioPlayer.enableRate = true
                audioPlayer.rate = Float(self.playbackSpeed)
                audioPlayer.prepareToPlay()
                self.player = audioPlayer
                self.activeState = .playing
                if !audioPlayer.play() {
                    throw RokBotError.invalidResponse(L10n.t("语音回放失败", "Replay playback failed"))
                }
            } catch is CancellationError {
                return
            } catch {
                guard self.requestSeq == seq else { return }
                let is404 = (error as? RokBotError)?.statusCode == 404
                self.errorTurnIdx = idx
                self.activeTurnIdx = -1
                self.activeState = .idle
                RokBotHaptics.reject()
                let msg: String
                if is404 && turn.speaker.lowercased() == "user" {
                    msg = L10n.t("该条用户原声缓存已过期", "User audio cache expired")
                } else if is404 {
                    msg = L10n.t("语音缓存已过期", "Audio cache expired")
                } else {
                    msg = error.localizedDescription
                }
                session.showToast(msg)

                if self.playingFullCall && idx + 1 < receipt.turns.count {
                    try? await Task.sleep(nanoseconds: 350_000_000)
                    if self.requestSeq == seq && self.playingFullCall {
                        self.playTurn(idx: idx + 1, sequential: true, agentId: agentId, receipt: receipt, session: session, voiceId: voiceId, speed: speed)
                    } else if self.requestSeq == seq {
                        self.audioSessionCoordinator.deactivateIfActive()
                    }
                } else {
                    self.playingFullCall = false
                    self.audioSessionCoordinator.deactivateIfActive()
                }

                Task { @MainActor [weak self] in
                    try? await Task.sleep(nanoseconds: 3_000_000_000)
                    if self?.errorTurnIdx == idx {
                        self?.errorTurnIdx = -1
                    }
                }
            }
        }
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        let playerID = ObjectIdentifier(player)
        Task { @MainActor [weak self] in
            guard let self, let currentPlayer = self.player, ObjectIdentifier(currentPlayer) == playerID else { return }
            let finishedIdx = self.activeTurnIdx
            self.player = nil
            self.advanceAfterTurnFinished(finishedIdx: finishedIdx, seq: self.requestSeq)
        }
    }

    nonisolated func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: (any Error)?) {
        let playerID = ObjectIdentifier(player)
        Task { @MainActor [weak self] in
            guard let self, let currentPlayer = self.player, ObjectIdentifier(currentPlayer) == playerID else { return }
            self.errorTurnIdx = self.activeTurnIdx
            self.stop(resetFullCall: true)
            RokBotHaptics.reject()
        }
    }
}

struct VoiceCallTranscriptSheet: View {
    let agentId: String
    let agentName: String
    let receipt: VoiceCallReceipt
    let session: AppSessionViewModel
    let voiceId: String?
    let speed: Double?

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @Environment(\.botTint) private var botTint
    @StateObject private var controller = VoiceReplayController()
    @State private var fetchedRecord: VoiceCallRecord? = nil
    @State private var isLoadingTurns = false

    private var effectiveReceipt: VoiceCallReceipt {
        guard let rec = fetchedRecord else { return receipt }
        var copy = receipt
        if !rec.turns.isEmpty { copy.turns = rec.turns }
        if copy.durationMs <= 0 && rec.durationMs > 0 { copy.durationMs = rec.durationMs }
        if copy.endedAtMs <= 0 && rec.endedAtMs > 0 { copy.endedAtMs = rec.endedAtMs }
        if rec.startedAtMs > 0 { copy.startedAtMs = rec.startedAtMs }
        if (copy.summary ?? "").isEmpty, let s = rec.summary, !s.isEmpty { copy.summary = s }
        if (copy.ending ?? "").isEmpty, let e = rec.ending, !e.isEmpty { copy.ending = e }
        return copy
    }

    private var dedupedTurns: [VoiceCallTurn] {
        var out: [VoiceCallTurn] = []
        for turn in effectiveReceipt.turns {
            let trimmed = turn.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }
            if let prev = out.last,
               prev.speaker.lowercased() == turn.speaker.lowercased(),
               prev.text.trimmingCharacters(in: .whitespacesAndNewlines) == trimmed {
                continue
            }
            out.append(turn)
        }
        return out
    }

    private var cleanReceipt: VoiceCallReceipt {
        var copy = effectiveReceipt
        copy.turns = dedupedTurns
        return copy
    }

    private var metaLine: String {
        let turns = dedupedTurns
        let eff = effectiveReceipt
        var parts: [String] = [formatVoiceCallDuration(eff.durationMs)]
        if eff.startedAtMs > 0 {
            parts.append(RokBotDateFormatter.chatSeparator(eff.startedAtMs))
        }
        if !turns.isEmpty {
            parts.append(L10n.t("\(turns.count) 条对话", "\(turns.count) turns"))
        }
        return parts.joined(separator: " · ")
    }

    private func cyclePlaybackSpeed() {
        let speeds: [Double] = [1.0, 1.25, 1.5, 2.0]
        if let idx = speeds.firstIndex(where: { abs($0 - controller.playbackSpeed) < 0.05 }) {
            controller.playbackSpeed = speeds[(idx + 1) % speeds.count]
        } else {
            controller.playbackSpeed = 1.0
        }
    }

    private var speedLabel: String {
        let s = controller.playbackSpeed
        if abs(s - 1.0) < 0.05 { return "1×" }
        if abs(s - 1.25) < 0.05 { return "1.25×" }
        if abs(s - 1.5) < 0.05 { return "1.5×" }
        return "2×"
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let accent = botTint.enabled ? botTint.strong : p.blueAccent
        let onAccent = botTint.enabled ? botTint.onSolid : Color.white
        let turns = dedupedTurns

        VStack(alignment: .leading, spacing: 0) {
            HStack(alignment: .center, spacing: 8) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(L10n.t("语音通话记录", "Voice call transcript"))
                        .font(.system(size: 18, weight: .bold))
                        .foregroundStyle(p.textPrimary)
                    Text(metaLine)
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.textSecondary)
                }

                Spacer(minLength: 4)

                if !turns.isEmpty {
                    Button {
                        RokBotHaptics.tick()
                        cyclePlaybackSpeed()
                    } label: {
                        Text(speedLabel)
                            .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                            .foregroundStyle(p.textPrimary)
                            .padding(.horizontal, 10)
                            .frame(height: 34)
                            .background(p.bgCard)
                            .clipShape(Capsule())
                            .overlay(Capsule().stroke(p.border, lineWidth: 1))
                    }
                    .buttonStyle(.plain)

                    Button {
                        RokBotHaptics.tick()
                        if controller.playingFullCall {
                            controller.stop(resetFullCall: true)
                        } else {
                            controller.playTurn(
                                idx: 0,
                                sequential: true,
                                agentId: agentId,
                                receipt: cleanReceipt,
                                session: session,
                                voiceId: voiceId,
                                speed: speed
                            )
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: controller.playingFullCall ? "stop.fill" : "play.fill")
                                .font(.system(size: 11, weight: .bold))
                            Text(controller.playingFullCall ? L10n.t("停止播放", "Stop") : L10n.t("播放全程", "Play Full Call"))
                                .font(.system(size: 13, weight: .semibold))
                        }
                        .foregroundStyle(controller.playingFullCall ? p.danger : onAccent)
                        .padding(.horizontal, 14)
                        .padding(.vertical, 8)
                        .background(controller.playingFullCall ? p.danger.opacity(0.14) : accent)
                        .clipShape(Capsule())
                        .overlay(
                            Capsule().stroke(controller.playingFullCall ? p.danger.opacity(0.5) : Color.clear, lineWidth: 1)
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 20)
            .padding(.bottom, 12)

            if turns.isEmpty,
               let summary = receipt.summary?.trimmingCharacters(in: .whitespacesAndNewlines),
               !summary.isEmpty,
               !summary.hasPrefix("Voice call (") {
                Text(summary)
                    .font(.system(size: 13))
                    .foregroundStyle(p.textSecondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 9)
                    .background(p.bgCard)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.border, lineWidth: RokBotSize.border))
                    .padding(.horizontal, 16)
                    .padding(.bottom, 12)
            }

            Rectangle().fill(p.border).frame(height: RokBotSize.divider)

            if turns.isEmpty {
                VStack(spacing: 10) {
                    Spacer(minLength: 24)
                    if isLoadingTurns {
                        ProgressView()
                            .tint(p.textSecondary)
                        Text(L10n.t("正在加载通话记录…", "Loading transcript…"))
                            .font(.system(size: 13.5))
                            .foregroundStyle(p.textMuted)
                    } else {
                        Text(L10n.t("本次通话未记录对话文本", "No transcript turns recorded for this call"))
                            .font(.system(size: 14))
                            .foregroundStyle(p.textMuted)
                    }
                    Spacer(minLength: 24)
                }
                .frame(maxWidth: .infinity)
            } else {
                ScrollView {
                    LazyVStack(spacing: 12) {
                        ForEach(Array(turns.enumerated()), id: \.offset) { idx, turn in
                            let replayState: VoiceTurnReplayState = {
                                if controller.activeTurnIdx == idx { return controller.activeState }
                                if controller.errorTurnIdx == idx { return .error }
                                return .idle
                            }()
                            turnRow(turn: turn, idx: idx, state: replayState, palette: p)
                        }
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 14)
                }
            }
        }
        .background(p.bgHeader.ignoresSafeArea())
        .presentationDragIndicator(.visible)
        .task(id: "\(agentId):\(receipt.callId)") {
            guard receipt.turns.isEmpty,
                  !receipt.callId.isEmpty,
                  (receipt.turnCount ?? 1) > 0,
                  fetchedRecord == nil else { return }
            isLoadingTurns = true
            defer { isLoadingTurns = false }
            if let loaded = try? await session.http.getVoiceCall(agentId: agentId, callId: receipt.callId) {
                fetchedRecord = loaded
            }
        }
        .onDisappear {
            controller.stop(resetFullCall: true)
        }
    }

    private func turnRow(turn: VoiceCallTurn, idx: Int, state: VoiceTurnReplayState, palette p: RokBotPalette) -> some View {
        let isUser = turn.speaker.lowercased() == "user"
        let bubbleBg: Color = {
            if isUser && botTint.enabled { return botTint.strong }
            if isUser { return p.userBubble }
            return p.bgCard
        }()
        let bubbleInk: Color = {
            if isUser && botTint.enabled { return botTint.onSolid }
            if isUser { return p.userBubbleText }
            return p.textPrimary
        }()

        return HStack(alignment: .center, spacing: 8) {
            if isUser {
                Spacer(minLength: 12)
                turnReplayButton(state: state, palette: p) {
                    RokBotHaptics.tick()
                    controller.playTurn(
                        idx: idx,
                        sequential: false,
                        agentId: agentId,
                        receipt: cleanReceipt,
                        session: session,
                        voiceId: voiceId,
                        speed: speed
                    )
                }
            }

            VStack(alignment: isUser ? .trailing : .leading, spacing: 3) {
                Text(isUser ? L10n.t("你", "You") : (agentName.isEmpty ? "Bot" : agentName))
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(p.textMuted)
                    .padding(.horizontal, 4)

                Text(turn.text)
                    .font(.system(size: 14.5))
                    .foregroundStyle(bubbleInk)
                    .textSelection(.enabled)
                    .padding(.horizontal, 13)
                    .padding(.vertical, 9)
                    .background(bubbleBg)
                    .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                            .stroke(isUser ? Color.clear : p.border, lineWidth: RokBotSize.border)
                    )
                    .frame(maxWidth: 268, alignment: isUser ? .trailing : .leading)
            }

            if !isUser {
                turnReplayButton(state: state, palette: p) {
                    RokBotHaptics.tick()
                    controller.playTurn(
                        idx: idx,
                        sequential: false,
                        agentId: agentId,
                        receipt: cleanReceipt,
                        session: session,
                        voiceId: voiceId,
                        speed: speed
                    )
                }
                Spacer(minLength: 12)
            }
        }
    }

    private func turnReplayButton(state: VoiceTurnReplayState, palette p: RokBotPalette, action: @escaping () -> Void) -> some View {
        let playingColor = Color(rokHex: "#10A37F")
        let bg: Color = switch state {
        case .playing: playingColor.opacity(0.16)
        case .error: p.danger.opacity(0.14)
        default: p.bgCard
        }
        let border: Color = switch state {
        case .playing: playingColor
        case .error: p.danger
        default: p.border
        }

        return Button(action: action) {
            ZStack {
                Circle()
                    .fill(bg)
                    .frame(width: 36, height: 36)
                    .overlay(Circle().stroke(border, lineWidth: state == .playing || state == .error ? 1.3 : RokBotSize.border))

                switch state {
                case .loading:
                    ProgressView()
                        .scaleEffect(0.7)
                        .tint(p.textSecondary)
                case .playing:
                    Image(systemName: "stop.fill")
                        .font(.system(size: 13, weight: .bold))
                        .foregroundStyle(playingColor)
                case .error:
                    Image(systemName: "exclamationmark.circle")
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(p.danger)
                case .idle:
                    Image(systemName: "play.fill")
                        .font(.system(size: 13, weight: .bold))
                        .foregroundStyle(p.textPrimary)
                        .offset(x: 1)
                }
            }
        }
        .buttonStyle(.plain)
        .disabled(state == .loading)
        .accessibilityLabel(
            state == .playing
                ? L10n.t("停止", "Stop")
                : (state == .error ? L10n.t("回放失败", "Replay error") : L10n.t("播放语音", "Play audio"))
        )
    }
}

func formatVoiceCallDurationClock(_ durationMs: Double) -> String {
    guard durationMs > 0 else { return "00:00" }
    let totalSec = max(1, Int(floor(durationMs / 1000.0)))
    let hours = totalSec / 3600
    let mins = (totalSec % 3600) / 60
    let secs = totalSec % 60
    if hours > 0 {
        return String(format: "%d:%02d:%02d", hours, mins, secs)
    }
    return String(format: "%02d:%02d", mins, secs)
}

func formatVoiceCallDuration(_ durationMs: Double) -> String {
    guard durationMs > 0 else { return L10n.t("未接通", "Not connected") }
    let totalSec = max(1, Int((durationMs / 1000.0).rounded()))
    let min = totalSec / 60
    let sec = totalSec % 60
    if min > 0 {
        return L10n.t("\(min)分\(sec)秒", "\(min)m \(sec)s")
    }
    return L10n.t("\(sec)秒", "\(sec)s")
}

private struct VoiceCallTransferSheet: View {
    let currentAgentId: String
    let candidates: [AgentSummary]
    let session: AppSessionViewModel
    let isTransferring: Bool
    let onSelectTarget: (AgentSummary, String?) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @State private var reason: String = ""

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            List {
                Section {
                    TextField(
                        L10n.t("转接说明（可选）", "Handoff note (optional)"),
                        text: $reason
                    )
                    .font(.system(size: 14))
                } header: {
                    Text(L10n.t("转接上下文", "Transfer context"))
                }

                Section {
                    if candidates.isEmpty {
                        ContentUnavailableView(
                            L10n.t("暂无可转接助手", "No other bots available"),
                            systemImage: "person.slash"
                        )
                        .listRowBackground(Color.clear)
                    } else {
                        ForEach(candidates) { bot in
                            Button {
                                RokBotHaptics.tick()
                                let trimmed = reason.trimmingCharacters(in: .whitespacesAndNewlines)
                                onSelectTarget(bot, trimmed.isEmpty ? nil : trimmed)
                            } label: {
                                HStack(spacing: 12) {
                                    AgentAvatarView(
                                        agent: bot,
                                        members: session.home.memberAvatars(for: bot),
                                        size: 34,
                                        globalStyle: session.globalAvatarStyle,
                                        http: session.http
                                    )
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(bot.name)
                                            .font(.system(size: 15, weight: .semibold))
                                            .foregroundStyle(p.textPrimary)
                                        let subtitle = !bot.description.isEmpty ? bot.description : bot.title
                                        if !subtitle.isEmpty {
                                            Text(subtitle)
                                                .font(.system(size: 12))
                                                .foregroundStyle(p.textSecondary)
                                                .lineLimit(1)
                                        }
                                    }
                                    Spacer()
                                    if isTransferring {
                                        ProgressView()
                                            .controlSize(.small)
                                    } else {
                                        Image(systemName: "phone.arrow.up.right")
                                            .font(.system(size: 13, weight: .semibold))
                                            .foregroundStyle(p.blueAccent)
                                    }
                                }
                                .padding(.vertical, 2)
                            }
                            .disabled(isTransferring)
                        }
                    }
                } header: {
                    Text(L10n.t("选择转接目标助手", "Transfer call to"))
                }
            }
            .navigationTitle(L10n.t("转接通话", "Transfer Call"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("取消", "Cancel")) { dismiss() }
                }
            }
        }
    }
}
