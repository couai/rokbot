import RokBotCore
import SwiftUI
#if canImport(AudioToolbox)
import AudioToolbox
#endif

/// Full-screen frosted dark incoming voice call popup (Bot-initiated proactive call).
struct IncomingCallOverlayView: View {
    let call: IncomingVoiceCall
    let session: AppSessionViewModel
    let onAccept: () -> Void
    let onDecline: () -> Void

    @State private var ringScale1: CGFloat = 0.72
    @State private var ringOpacity1: Double = 0.55
    @State private var ringScale2: CGFloat = 0.72
    @State private var ringOpacity2: Double = 0.45
    @State private var acceptPulse = false
    @State private var ringTask: Task<Void, Never>?
    @State private var expiryTask: Task<Void, Never>?

    private var agent: AgentSummary? {
        session.home.agent(for: call.agentId)
    }

    private var displayName: String {
        if let n = call.agentName, !n.isEmpty { return n }
        return agent?.name ?? call.agentId
    }

    private var displayTitle: String {
        if let t = call.agentTitle, !t.isEmpty { return t }
        return agent?.title ?? ""
    }

    private var accentColor: Color {
        if let parsed = AvatarHelpers.parseColor(call.avatarColor ?? agent?.avatarColor) {
            return parsed
        }
        return Color(red: 0.23, green: 0.51, blue: 0.96)
    }

    private var avatarStyle: BotAvatarStyle {
        if let raw = call.avatarStyle, let s = BotAvatarStyle(rawValue: raw) { return s }
        if let agent { return agent.avatarStyle }
        return session.globalAvatarStyle
    }

    var body: some View {
        ZStack {
            // Frosted dark backdrop with subtle bot-accent ambient aura
            LinearGradient(
                colors: [
                    Color(red: 0.08, green: 0.09, blue: 0.13),
                    Color(red: 0.05, green: 0.06, blue: 0.09),
                    Color(red: 0.03, green: 0.04, blue: 0.05),
                ],
                startPoint: .top,
                endPoint: .bottom
            )
            .ignoresSafeArea()

            RadialGradient(
                colors: [
                    accentColor.opacity(0.42),
                    accentColor.opacity(0.14),
                    .clear,
                ],
                center: UnitPoint(x: 0.5, y: 0.24),
                startRadius: 20,
                endRadius: 340
            )
            .ignoresSafeArea()

            VStack(spacing: 0) {
                // Top liquid-glass badge
                HStack(spacing: 6) {
                    Image(systemName: "phone.arrow.down.left.fill")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(Color(red: 0.20, green: 0.82, blue: 0.48))
                    Text(
                        call.urgent
                            ? L10n.t("紧急语音来电", "Urgent Voice Call")
                            : L10n.t("语音来电", "Incoming Voice Call")
                    )
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(.white.opacity(0.92))
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 8)
                .background(.white.opacity(0.11), in: Capsule())
                .overlay(Capsule().stroke(.white.opacity(0.18), lineWidth: 0.75))
                .padding(.top, 26)

                Spacer(minLength: 28)

                // Center pulsing sonar rings + living avatar
                ZStack {
                    Circle()
                        .stroke(accentColor.opacity(0.65), lineWidth: 1.5)
                        .frame(width: 210, height: 210)
                        .scaleEffect(ringScale1)
                        .opacity(ringOpacity1)

                    Circle()
                        .stroke(.white.opacity(0.45), lineWidth: 1.2)
                        .frame(width: 176, height: 176)
                        .scaleEffect(ringScale2)
                        .opacity(ringOpacity2)

                    Circle()
                        .fill(.white.opacity(0.08))
                        .frame(width: 132, height: 132)
                        .overlay(Circle().stroke(.white.opacity(0.22), lineWidth: 1))

                    if let agent {
                        AgentAvatarView(
                            agent: agent,
                            members: session.home.memberAvatars(for: agent),
                            size: 110,
                            showRunningDot: false,
                            globalStyle: session.globalAvatarStyle,
                            http: session.http,
                            livingState: .spawning
                        )
                    } else {
                        RokBotLivingAvatar(
                            style: avatarStyle,
                            seed: call.agentId,
                            name: displayName,
                            shape: call.avatarShape ?? "blob",
                            accentHex: call.avatarColor ?? "#3B82F6",
                            size: 110,
                            isActive: true,
                            livingState: .spawning
                        )
                    }
                }
                .frame(height: 216)

                Text(displayName)
                    .font(.system(size: 30, weight: .bold))
                    .foregroundStyle(.white)
                    .lineLimit(1)
                    .padding(.top, 14)

                if !displayTitle.isEmpty {
                    Text(displayTitle)
                        .font(.system(size: 14.5, weight: .medium))
                        .foregroundStyle(.white.opacity(0.62))
                        .lineLimit(1)
                        .padding(.top, 4)
                }

                if let reason = call.reason, !reason.isEmpty {
                    Text(reason)
                        .font(.system(size: 14.5))
                        .foregroundStyle(.white.opacity(0.92))
                        .multilineTextAlignment(.center)
                        .lineSpacing(3)
                        .padding(.horizontal, 18)
                        .padding(.vertical, 13)
                        .frame(maxWidth: 316)
                        .background(.white.opacity(0.10), in: RoundedRectangle(cornerRadius: 20, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 20, style: .continuous)
                                .stroke(.white.opacity(0.16), lineWidth: 0.8)
                        )
                        .padding(.top, 22)
                }

                Text(L10n.t("正在响铃…", "Ringing…"))
                    .font(.system(size: 13, weight: .medium))
                    .foregroundStyle(.white.opacity(acceptPulse ? 0.85 : 0.45))
                    .padding(.top, 20)

                Spacer(minLength: 32)

                // Bottom Decline / Answer buttons
                HStack(spacing: 0) {
                    Spacer()
                    Button {
                        RokBotHaptics.reject()
                        onDecline()
                    } label: {
                        VStack(spacing: 11) {
                            Image(systemName: "phone.down.fill")
                                .font(.system(size: 27, weight: .semibold))
                                .foregroundStyle(.white)
                                .frame(width: 74, height: 74)
                                .background(Color(red: 0.94, green: 0.27, blue: 0.27), in: Circle())
                                .shadow(color: Color(red: 0.94, green: 0.27, blue: 0.27).opacity(0.45), radius: 18, y: 8)
                            Text(L10n.t("挂断", "Decline"))
                                .font(.system(size: 13.5, weight: .medium))
                                .foregroundStyle(.white.opacity(0.88))
                        }
                    }
                    .buttonStyle(RokBotTactileButtonStyle())
                    .accessibilityLabel(L10n.t("挂断", "Decline"))

                    Spacer()
                    Spacer()

                    Button {
                        RokBotHaptics.confirm()
                        onAccept()
                    } label: {
                        VStack(spacing: 11) {
                            Image(systemName: "phone.fill")
                                .font(.system(size: 27, weight: .semibold))
                                .foregroundStyle(.white)
                                .frame(width: 74, height: 74)
                                .background(Color(red: 0.13, green: 0.77, blue: 0.37), in: Circle())
                                .scaleEffect(acceptPulse ? 1.06 : 1.0)
                                .shadow(color: Color(red: 0.13, green: 0.77, blue: 0.37).opacity(0.50), radius: 18, y: 8)
                            Text(L10n.t("接听", "Answer"))
                                .font(.system(size: 13.5, weight: .medium))
                                .foregroundStyle(.white.opacity(0.88))
                        }
                    }
                    .buttonStyle(RokBotTactileButtonStyle())
                    .accessibilityLabel(L10n.t("接听", "Answer"))

                    Spacer()
                }
                .padding(.bottom, 54)
            }
            .padding(.horizontal, 24)
        }
        .transition(.opacity.combined(with: .scale(scale: 1.02)))
        .onAppear {
            withAnimation(.easeOut(duration: 2.1).repeatForever(autoreverses: false)) {
                ringScale1 = 1.18
                ringOpacity1 = 0
            }
            withAnimation(.easeOut(duration: 2.1).delay(0.65).repeatForever(autoreverses: false)) {
                ringScale2 = 1.16
                ringOpacity2 = 0
            }
            withAnimation(.easeInOut(duration: 1.1).repeatForever(autoreverses: true)) {
                acceptPulse = true
            }
            startRingLoop()
            expiryTask?.cancel()
            let nowMs = Date().timeIntervalSince1970 * 1000.0
            let remainingMs = call.expiresAtMs - nowMs
            if remainingMs <= 0 {
                onDecline()
            } else {
                expiryTask = Task { @MainActor in
                    try? await Task.sleep(nanoseconds: UInt64(remainingMs * 1_000_000))
                    guard !Task.isCancelled else { return }
                    onDecline()
                }
            }
        }
        .onDisappear {
            ringTask?.cancel()
            ringTask = nil
            expiryTask?.cancel()
            expiryTask = nil
        }
    }

    private func startRingLoop() {
        ringTask?.cancel()
        ringTask = Task { @MainActor in
            while !Task.isCancelled {
                #if !targetEnvironment(simulator) && canImport(AudioToolbox)
                AudioServicesPlaySystemSound(kSystemSoundID_Vibrate)
                #endif
                RokBotHaptics.tick()
                try? await Task.sleep(nanoseconds: 2_800_000_000)
            }
        }
    }
}

struct IncomingCallOverlayHost: View {
    @Bindable var session: AppSessionViewModel

    var body: some View {
        if let call = session.activeIncomingCall {
            IncomingCallOverlayView(
                call: call,
                session: session,
                onAccept: { session.acceptIncomingCall(call) },
                onDecline: { session.declineIncomingCall(call) }
            )
            .zIndex(120)
        }
    }
}
