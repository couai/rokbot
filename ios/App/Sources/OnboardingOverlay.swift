import RokBotCore
import SwiftUI

struct OnboardingOverlay: View {
    @Bindable var session: AppSessionViewModel
    @Environment(\.colorScheme) private var scheme
    @State private var currentStep: Int = 0

    private struct StepInfo: Identifiable {
        let id: Int
        let icon: String
        let accentHex: String
        let titleZh: String
        let titleEn: String
        let bodyZh: String
        let bodyEn: String
    }

    private let steps: [StepInfo] = [
        StepInfo(
            id: 0,
            icon: "bubble.left.and.bubble.right.fill",
            accentHex: "#2563EB",
            titleZh: "多智能体协同工作区",
            titleEn: "Multi-Bot Workspace",
            bodyZh: "创建专属 Bot 与多 Bot 群聊，支持置顶分组、实时任务进度胶囊与后台离线草稿。",
            bodyEn: "Create specialized Bots and multi-Bot group chats with pinned sections, live task progress, and offline drafts."
        ),
        StepInfo(
            id: 1,
            icon: "puzzlepiece.extension.fill",
            accentHex: "#8B5CF6",
            titleZh: "应用与插件市场",
            titleEn: "Apps & Plugin Marketplace",
            bodyZh: "在一个统一市场中管理连接应用、MCP、桌面 CUA 操控，以及主题与自定义扩展插件。",
            bodyEn: "Manage connected apps, MCP, CUA desktop control, live UI themes, and custom extensions in one unified Marketplace."
        ),
        StepInfo(
            id: 2,
            icon: "bolt.horizontal.circle.fill",
            accentHex: "#10B981",
            titleZh: "免费模型预设与例行任务",
            titleEn: "Free Models & Routines",
            bodyZh: "设置 -> 模型支持 OpenRouter、Groq、Ollama 等一键接入；支持定时计划与 Webhook 触发例行任务。",
            bodyEn: "Quick-connect free or local models like OpenRouter, Groq & Ollama in Settings, plus scheduled and webhook-triggered routines."
        ),
        StepInfo(
            id: 3,
            icon: "person.2.circle.fill",
            accentHex: "#F97316",
            titleZh: "多账号随时一键切换",
            titleEn: "Multi-Account Switcher",
            bodyZh: "点击首页左上角头像进入设置，长按头像或在设置顶部账号卡片中可跨 Host 与多账号无缝切换。",
            bodyEn: "Tap your avatar on Home for Settings, or long-press it / open the Account card in Settings to switch across saved accounts and Hosts."
        ),
    ]

    var body: some View {
        let _ = session.language
        let p = RokBotPalette.forScheme(scheme)
        let step = steps[min(max(0, currentStep), steps.count - 1)]
        let stepColor = Color(rokHex: step.accentHex)

        ZStack {
            Color.black.opacity(scheme == .dark ? 0.65 : 0.42)
                .ignoresSafeArea()
                .onTapGesture {}

            VStack(spacing: 18) {
                HStack {
                    Text(L10n.t("欢迎使用 RokBot", "Welcome to RokBot"))
                        .font(.system(size: 13, weight: .bold))
                        .foregroundStyle(p.textSecondary)
                    Spacer()
                    Button {
                        RokBotHaptics.tick()
                        session.completeOnboarding()
                    } label: {
                        Text(L10n.t("跳过", "Skip"))
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(p.textSecondary)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 5)
                            .background(p.bgSurface2)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }

                TabView(selection: $currentStep) {
                    ForEach(steps) { item in
                        let c = Color(rokHex: item.accentHex)
                        VStack(spacing: 16) {
                            ZStack {
                                Circle()
                                    .fill(c.opacity(scheme == .dark ? 0.22 : 0.12))
                                    .frame(width: 84, height: 84)
                                Image(systemName: item.icon)
                                    .font(.system(size: 36, weight: .semibold))
                                    .foregroundStyle(c)
                            }
                            .padding(.top, 6)

                            Text(L10n.isChinese ? item.titleZh : item.titleEn)
                                .font(.system(size: 20, weight: .bold))
                                .foregroundStyle(p.textPrimary)
                                .multilineTextAlignment(.center)

                            Text(L10n.isChinese ? item.bodyZh : item.bodyEn)
                                .font(.system(size: 14.5))
                                .foregroundStyle(p.textSecondary)
                                .multilineTextAlignment(.center)
                                .lineSpacing(4)
                                .padding(.horizontal, 6)
                        }
                        .tag(item.id)
                    }
                }
                .tabViewStyle(.page(indexDisplayMode: .never))
                .frame(height: 250)

                // Step indicator dots
                HStack(spacing: 8) {
                    ForEach(steps) { item in
                        Capsule()
                            .fill(item.id == currentStep ? stepColor : p.border)
                            .frame(width: item.id == currentStep ? 22 : 7, height: 7)
                            .animation(.spring(response: 0.28, dampingFraction: 0.8), value: currentStep)
                    }
                }

                HStack(spacing: 10) {
                    if currentStep > 0 {
                        Button {
                            RokBotHaptics.tick()
                            withAnimation(.spring(response: 0.3, dampingFraction: 0.85)) {
                                currentStep -= 1
                            }
                        } label: {
                            Text(L10n.t("上一步", "Back"))
                                .font(.system(size: 15, weight: .semibold))
                                .foregroundStyle(p.textPrimary)
                                .frame(maxWidth: .infinity)
                                .frame(height: 46)
                                .background(p.bgSurface2)
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    }

                    Button {
                        if currentStep < steps.count - 1 {
                            RokBotHaptics.tick()
                            withAnimation(.spring(response: 0.3, dampingFraction: 0.85)) {
                                currentStep += 1
                            }
                        } else {
                            RokBotHaptics.confirm()
                            session.completeOnboarding()
                        }
                    } label: {
                        Text(currentStep < steps.count - 1
                             ? L10n.t("下一步", "Next")
                             : L10n.t("开始使用", "Get Started"))
                            .font(.system(size: 15, weight: .bold))
                            .foregroundStyle(.white)
                            .frame(maxWidth: .infinity)
                            .frame(height: 46)
                            .background(stepColor)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(22)
            .background(p.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: 26, style: .continuous))
            .overlay(
                RoundedRectangle(cornerRadius: 26, style: .continuous)
                    .stroke(p.border, lineWidth: 1)
            )
            .shadow(color: p.shadowAmbient, radius: 24, y: 12)
            .padding(.horizontal, 22)
            .frame(maxWidth: 440)
        }
        .transition(.opacity.combined(with: .scale(scale: 0.96)))
    }
}
