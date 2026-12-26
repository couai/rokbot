import RokBotCore
import SwiftUI

private struct FloatingMascotSpec: Identifiable {
    let id: Int
    let seed: String
    let shape: String
    let hex: String
    let xFrac: CGFloat
    let yFrac: CGFloat
    let size: CGFloat
    let baseRotateDeg: Double
    let driftX: CGFloat
    let driftY: CGFloat
    let swayDeg: Double
    let period: Double
    let phase: Double
    let blur: CGFloat
    let alpha: Double
    let isHero: Bool
}

// Concept A — Soft Atmospheric Light Orbital (7 diverse 3D organic mascots with depth of field)
private let welcomeMascotSpecs: [FloatingMascotSpec] = [
    FloatingMascotSpec(id: 0, seed: "m-hex", shape: "hex", hex: "#94A3B8", xFrac: 0.43, yFrac: 0.20, size: 66, baseRotateDeg: -8, driftX: 4, driftY: 6, swayDeg: 2.0, period: 6.4, phase: 0.2, blur: 1.6, alpha: 0.88, isHero: false),
    FloatingMascotSpec(id: 1, seed: "m-star", shape: "star", hex: "#F59E0B", xFrac: 0.20, yFrac: 0.31, size: 104, baseRotateDeg: -10, driftX: 6, driftY: -5, swayDeg: 2.2, period: 7.1, phase: 1.3, blur: 0, alpha: 0.98, isHero: false),
    FloatingMascotSpec(id: 2, seed: "m-cloud", shape: "cloud", hex: "#F97316", xFrac: 0.74, yFrac: 0.285, size: 114, baseRotateDeg: 4, driftX: -6, driftY: 7, swayDeg: -1.9, period: 7.8, phase: 2.4, blur: 0, alpha: 1.0, isHero: false),
    FloatingMascotSpec(id: 3, seed: "m-square", shape: "square", hex: "#8B5CF6", xFrac: 0.11, yFrac: 0.525, size: 82, baseRotateDeg: -14, driftX: 5, driftY: 6, swayDeg: -2.4, period: 6.2, phase: 3.1, blur: 0.5, alpha: 0.96, isHero: false),
    FloatingMascotSpec(id: 4, seed: "m-heart", shape: "heart", hex: "#F43F5E", xFrac: 0.88, yFrac: 0.455, size: 84, baseRotateDeg: 10, driftX: -5, driftY: 5, swayDeg: 2.1, period: 6.9, phase: 4.0, blur: 0, alpha: 0.98, isHero: false),
    FloatingMascotSpec(id: 5, seed: "m-teardrop", shape: "teardrop", hex: "#14B8A6", xFrac: 0.26, yFrac: 0.695, size: 106, baseRotateDeg: -6, driftX: 6, driftY: -6, swayDeg: 1.8, period: 7.9, phase: 0.9, blur: 0, alpha: 1.0, isHero: false),
    FloatingMascotSpec(id: 6, seed: "m-hero", shape: "blob", hex: "#1D7AFC", xFrac: 0.73, yFrac: 0.68, size: 126, baseRotateDeg: 6, driftX: -7, driftY: -5, swayDeg: 1.7, period: 8.5, phase: 5.0, blur: 0, alpha: 1.0, isHero: true),
]

struct WelcomeView: View {
    @Bindable var session: AppSessionViewModel
    var onGetStarted: () -> Void

    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var appeared: Bool = false

    var body: some View {
        let _ = session.language
        let p = RokBotPalette.forScheme(scheme)
        let isDark = scheme == .dark
        let canvasBg = isDark ? Color(rokHex: "#111114") : Color(rokHex: "#FCFCFC")
        let titleColor = isDark ? Color(rokHex: "#FAFAFA") : Color(rokHex: "#0F172A")
        let subtitleColor = isDark ? Color(rokHex: "#A1A1AA") : Color(rokHex: "#52525B")
        let footerColor = isDark ? Color(rokHex: "#71717A") : Color(rokHex: "#94A3B8")
        let ctaBg = isDark ? Color.white : Color(rokHex: "#0B0B0B")
        let ctaText = isDark ? Color(rokHex: "#0A0A0A") : Color.white

        ZStack {
            canvasBg.ignoresSafeArea()

            // Layer 1: Multi-scale drifting RokBot mascot tiles framing outer edges
            GeometryReader { geo in
                TimelineView(.animation(minimumInterval: 1.0 / 60.0, paused: reduceMotion || scenePhase != .active)) { timeline in
                    let t = reduceMotion ? 0.0 : timeline.date.timeIntervalSinceReferenceDate
                    let haloScale = reduceMotion ? 1.0 : (1.0 + 0.06 * sin(t * 1.5))

                    ZStack {
                        // Subtle atmospheric dual-tone mist strictly behind floating mascots
                        Circle()
                            .fill(
                                RadialGradient(
                                    colors: [
                                        Color(rokHex: isDark ? "#2563EB" : "#38BDF8").opacity(isDark ? 0.18 : 0.14),
                                        Color(rokHex: isDark ? "#7C3AED" : "#A78BFA").opacity(isDark ? 0.10 : 0.08),
                                        Color.clear,
                                    ],
                                    center: .center,
                                    startRadius: 12,
                                    endRadius: 190
                                )
                            )
                            .frame(width: 380, height: 380)
                            .scaleEffect(haloScale)
                            .position(x: geo.size.width / 2, y: geo.size.height / 2)
                            .zIndex(-1)

                        ForEach(welcomeMascotSpecs) { spec in
                            let angle = (t / spec.period) * 2.0 * .pi + spec.phase
                            let wave = reduceMotion ? 0.0 : sin(angle)
                            let dx = spec.driftX * CGFloat(wave)
                            let dy = spec.driftY * CGFloat(spec.id % 2 == 0 ? wave : -wave)

                            RokBotLivingAvatar(
                                style: .orb,
                                seed: spec.seed,
                                name: spec.shape,
                                shape: spec.shape,
                                accentHex: spec.hex,
                                size: spec.size,
                                isActive: spec.isHero
                            )
                            .shadow(
                                color: Color(rokHex: spec.hex).opacity(isDark ? 0.34 : 0.22),
                                radius: spec.size * 0.14,
                                x: 0,
                                y: spec.size * 0.08
                            )
                            .blur(radius: spec.blur)
                            .rotationEffect(.degrees(spec.baseRotateDeg + spec.swayDeg * wave))
                            .position(
                                x: geo.size.width * spec.xFrac + dx,
                                y: geo.size.height * spec.yFrac + dy
                            )
                            .opacity(appeared ? spec.alpha : 0.35 * spec.alpha)
                            .zIndex(1)
                        }
                    }
                }
            }
            .ignoresSafeArea()
            .allowsHitTesting(false)

            // Layer 2: Foreground controls, dead-center typography, bottom CTA + footer
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Spacer()

                    Menu {
                        Button {
                            RokBotHaptics.tick()
                            session.setLanguage(.system)
                        } label: {
                            HStack {
                                Text(L10n.t("跟随系统", "System"))
                                if session.language == .system {
                                    Image(systemName: "checkmark")
                                }
                            }
                        }
                        Divider()
                        ForEach(AppLanguage.supportedLanguages) { lang in
                            Button {
                                RokBotHaptics.tick()
                                session.setLanguage(lang)
                            } label: {
                                HStack {
                                    Text(lang.nativeName == lang.englishName ? lang.nativeName : "\(lang.nativeName) (\(lang.englishName))")
                                    if session.language == lang {
                                        Image(systemName: "checkmark")
                                    }
                                }
                            }
                        }
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "globe")
                                .font(.system(size: 13, weight: .medium))
                            Text(session.language == .system ? L10n.t("跟随系统", "System") : session.language.nativeName)
                                .font(.system(size: 13, weight: .semibold))
                                .lineLimit(1)
                        }
                        .foregroundStyle(p.textPrimary)
                        .padding(.horizontal, 12)
                        .frame(height: 36)
                        .background(p.bgCard.opacity(0.92))
                        .clipShape(Capsule())
                        .overlay(Capsule().stroke(p.border, lineWidth: RokBotSize.border))
                    }

                    CircleIconButton(
                        systemName: isDark ? "moon.fill" : "sun.max",
                        accessibilityLabel: L10n.t("切换主题", "Toggle theme")
                    ) {
                        session.setAppearance(isDark ? .light : .dark)
                    }
                }
                .padding(.horizontal, 20)
                .padding(.top, 12)

                Spacer()

                VStack(spacing: 10) {
                    Text("RokBot")
                        .font(.system(size: 38, weight: .bold))
                        .tracking(-0.9)
                        .foregroundStyle(titleColor)
                        .multilineTextAlignment(.center)

                    Text(L10n.t(
                        "你的全天候私有 AI 团队\n真正替你把事情做完",
                        "Your team of always-on Bots\nthat finish the work"
                    ))
                    .font(.system(size: 16))
                    .foregroundStyle(subtitleColor)
                    .multilineTextAlignment(.center)
                    .lineSpacing(4)
                    .padding(.horizontal, 16)
                }
                .offset(y: appeared ? 0 : 12)
                .opacity(appeared ? 1.0 : 0.0)

                Spacer()

                Button {
                    RokBotHaptics.confirm()
                    onGetStarted()
                } label: {
                    HStack(spacing: 8) {
                        Text(L10n.t("开始使用", "Connect to Host"))
                            .font(.system(size: 16, weight: .semibold))
                        Image(systemName: "arrow.right")
                            .font(.system(size: 15, weight: .semibold))
                    }
                    .foregroundStyle(ctaText)
                    .frame(maxWidth: 460)
                    .frame(height: 52)
                    .background(ctaBg)
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .padding(.horizontal, 24)
                .padding(.top, 8)

                Text(L10n.t(
                    "私有部署 · 数据与记忆完全掌握在自己手中",
                    "Self-hosted · Your data & memory stay in your control"
                ))
                .font(.system(size: 12))
                .foregroundStyle(footerColor)
                .multilineTextAlignment(.center)
                .padding(.horizontal, 24)
                .padding(.top, 12)
                .padding(.bottom, 16)
            }
        }
        .onAppear {
            if reduceMotion {
                appeared = true
            } else {
                withAnimation(.spring(response: 0.48, dampingFraction: 0.86)) {
                    appeared = true
                }
            }
        }
    }
}
