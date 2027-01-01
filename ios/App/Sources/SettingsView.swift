import AVFoundation
import Charts
import PhotosUI
import RokBotCore
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// MARK: - Helpers (Language Variant, Friendly Sound Labels)

private let languageVariantDefaultsKey = "rokbot.languageVariant"
private let maxQuickPhraseLength = 120

private func effectiveLanguageKey(for language: AppLanguage) -> String {
    if language == .zhCN, UserDefaults.standard.string(forKey: languageVariantDefaultsKey) == "zh-TW" {
        return "zh-TW"
    }
    return language.rawValue
}

private func friendlyLanguageLabel(_ key: String) -> String {
    if key == "system" { return L10n.t("跟随系统", "System") }
    return AppLanguage.fromCode(key).nativeName
}

private func friendlySoundLabel(_ soundKey: String) -> String {
    let norm = NotificationSoundCatalog.normalize(soundKey)
    switch norm {
    case "ping-1-open-blip": return L10n.t("轻柔提示音", "Open Blip")
    case "ping-2-tick": return L10n.t("清脆滴答", "Tick")
    case "ping-3-double-tick": return L10n.t("双响提示", "Double Tick")
    case "ping-4-chime-a": return L10n.t("铃音 A", "Chime A")
    case "ping-5-chime-b": return L10n.t("铃音 B", "Chime B")
    case "custom": return L10n.t("自定义", "Custom")
    default: return L10n.t("轻柔提示音", "Open Blip")
    }
}

// MARK: - SettingsView

private struct SettingsHiddenCallButtonHost: View {
    let session: AppSessionViewModel
    let onTap: () -> Void

    var body: some View {
        let agent = session.voiceCallAgentId.flatMap { session.home.agent(for: $0) }
        HiddenCallButton(
            durationSeconds: session.voiceCall.durationSeconds,
            compact: true,
            agent: agent,
            avatarStyle: session.globalAvatarStyle,
            isMuted: session.voiceCall.isMuted,
            callState: session.voiceCall.state,
            http: session.http,
            onTap: onTap
        )
    }
}

struct SettingsView: View {
    @Bindable var session: AppSessionViewModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @State private var vm: SettingsViewModel
    @State private var path: [SettingsPage] = []
    @State private var highlightedAnchor: String?

    // Account metadata fetched from /local/profile
    @State private var profileMeta: ProfileResponse? = nil

    // Local optimistic states for Host settings so failed mutations roll back cleanly with explicit error banner
    @State private var autoTimeZone: Bool = true
    @State private var autoReviewEnabled: Bool = false
    @State private var localToolPermission: String = "ask"
    @State private var highRiskCommandApprovalEnabled: Bool = true
    @State private var notificationsEnabled: Bool = true
    @State private var notificationFrequency: String = "every-reply"
    @State private var notificationSound: String = LocalNotificationManager.shared.selectedSound
    @State private var playNotificationSound: Bool = LocalNotificationManager.shared.playSound

    @State private var mutationError: String? = nil

    @State private var showSignOutConfirm = false
    @State private var showAccountSignInSheet = false
    @State private var showAccountSwitcher = false

    init(session: AppSessionViewModel) {
        self.session = session
        _vm = State(initialValue: SettingsViewModel(session: session))
    }

    enum SettingsPage: String, Hashable {
        case account, usage, autoReview, vault, memory, plugins, connectors, avatarStyle, widgetStyle, computers, timezone, migrate, models, suggestions, proactive, taskProgress, notifications, appearance, language, haptics, context, library, connection, diagnostics, updates, about
    }

    private var accountDisplayName: String {
        if let name = profileMeta?.displayName, !name.isEmpty { return name }
        if !vm.profileName.isEmpty { return vm.profileName }
        if let name = session.profileDisplayName, !name.isEmpty { return name }
        if let name = session.hostProfile?.user?.displayName, !name.isEmpty { return name }
        return accountUsername.isEmpty ? "RokBot" : accountUsername
    }

    private var accountAvatarDataUrl: String? {
        profileMeta?.avatarDataUrl ?? vm.profileAvatarDataUrl ?? session.profileAvatarDataUrl
    }

    private var accountUsername: String {
        profileMeta?.username ?? session.hostProfile?.user?.username ?? ""
    }

    private var accountRole: String {
        profileMeta?.role ?? session.hostProfile?.user?.role ?? ""
    }

    private var isMemberRole: Bool {
        accountRole.lowercased() == "member"
    }

    private var isAdminRole: Bool {
        accountRole.lowercased() == "admin"
    }

    private var accountHostLabel: String {
        if let hostName = profileMeta?.hostName, !hostName.isEmpty { return hostName }
        if let raw = session.hostProfile?.gatewayUrl, let url = URL(string: raw), let h = url.host, !h.isEmpty {
            return h
        }
        return session.hostProfile?.gatewayUrl ?? "RokBot Host"
    }

    private var accountSubtitle: String {
        var parts: [String] = []
        if !accountUsername.isEmpty { parts.append("@\(accountUsername)") }
        parts.append(accountHostLabel)
        return parts.joined(separator: " · ")
    }

    var body: some View {
        let _ = session.language
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack(path: $path) {
            ZStack(alignment: .top) {
                ScrollViewReader { proxy in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 14) {
                            Color.clear.frame(height: 64)
                            if let mutationError {
                                errorBanner(mutationError, palette: p) {
                                    self.mutationError = nil
                                }
                            }

                            // 1. Account & Usage (1:1 r7-android-settings.png)
                            RokBotCardGroup {
                                Button {
                                    RokBotHaptics.lightClick()
                                    path.append(.account)
                                } label: {
                                    HStack(spacing: 12) {
                                        UserProfileAvatarView(
                                            name: accountDisplayName,
                                            dataUrl: accountAvatarDataUrl,
                                            size: 48
                                        )
                                        VStack(alignment: .leading, spacing: 3) {
                                            HStack(spacing: 6) {
                                                Text(accountDisplayName)
                                                    .font(.system(size: RokBotType.listTitleSize, weight: .semibold))
                                                    .foregroundStyle(p.textPrimary)
                                                    .lineLimit(1)
                                                if !accountRole.isEmpty {
                                                    let isAdmin = accountRole.lowercased() == "admin"
                                                    Text(isAdmin ? L10n.t("管理员", "Admin") : L10n.t("成员", "Member"))
                                                        .font(.system(size: 10.5, weight: .semibold))
                                                        .foregroundStyle(p.textPrimary)
                                                        .padding(.horizontal, 7)
                                                        .padding(.vertical, 2)
                                                        .background(isAdmin ? p.accent.opacity(0.12) : p.bgSurface2)
                                                        .clipShape(Capsule())
                                                        .overlay(Capsule().stroke(p.border, lineWidth: 0.8))
                                                }
                                            }
                                            Text(accountSubtitle)
                                                .font(.system(size: 13))
                                                .foregroundStyle(p.textSecondary)
                                                .lineLimit(1)
                                        }
                                        Spacer()
                                        ChevronGlyph()
                                    }
                                    .padding(.horizontal, 16)
                                    .padding(.vertical, 12)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .id("account")
                                .background(highlightBg("account", palette: p))

                                RokBotDivider()

                                navRow(
                                    title: L10n.t("切换 / 管理账号", "Switch / Manage Accounts"),
                                    icon: "person.2.circle",
                                    trailing: session.savedAccounts.count > 1 ? "\(session.savedAccounts.count)" : nil,
                                    palette: p
                                ) {
                                    showAccountSwitcher = true
                                }
                            }

                            // 1. Preferences
                            let freqLabel: String = {
                                switch notificationFrequency {
                                case "task-complete": return L10n.t("仅任务完成", "Task complete")
                                case "attention-only", "action-needed": return L10n.t("仅需处理", "Needs attention")
                                default: return L10n.t("每条回复", "Every reply")
                                }
                            }()
                            sectionLabel(L10n.t("偏好设置", "Preferences"), palette: p)
                            RokBotCardGroup {
                                navRow(
                                    title: L10n.t("外观与交互", "Appearance & Interaction"),
                                    icon: "paintpalette",
                                    trailing: "\(session.appearance.displayName) · \(friendlyLanguageLabel(effectiveLanguageKey(for: session.language)))",
                                    palette: p
                                ) {
                                    path.append(.appearance)
                                }
                                .id("appearance")
                                .background(highlightBg("appearance", palette: p))

                                RokBotDivider()

                                navRow(
                                    title: L10n.t("桌面小卡片", "Home Screen Widgets"),
                                    icon: "square.grid.2x2",
                                    trailing: session.widgetStyle.summaryLabel(isChinese: session.effectiveLocaleCode.lowercased().hasPrefix("zh")),
                                    palette: p
                                ) {
                                    path.append(.widgetStyle)
                                }
                                .id("widget-style")
                                .background(highlightBg("widget-style", palette: p))

                                RokBotDivider()

                                navRow(
                                    title: L10n.t("对话与流式", "Chat & Streaming"),
                                    icon: "sparkles",
                                    trailing: session.streamingReplies ? L10n.t("流式开", "Streaming on") : L10n.t("流式关", "Streaming off"),
                                    palette: p
                                ) {
                                    path.append(.suggestions)
                                }
                                .id("input-suggestions")
                                .background(highlightBg("input-suggestions", palette: p))

                                RokBotDivider()

                                navRow(title: L10n.t("主动互动", "Proactive"), icon: "bolt.fill", palette: p) {
                                    path.append(.proactive)
                                }
                                .id("proactive-interaction")
                                .background(highlightBg("proactive-interaction", palette: p))

                                RokBotDivider()

                                navSubtitleRow(
                                    title: L10n.t("任务进度看板", "Task Progress Board"),
                                    subtitle: L10n.t("查看并管理所有 Bot 的进行中任务", "Track and manage active tasks across Bots"),
                                    icon: "checklist",
                                    palette: p
                                ) {
                                    path.append(.taskProgress)
                                }
                                .id("task-progress")
                                .background(highlightBg("task-progress", palette: p))

                                RokBotDivider()

                                navRow(
                                    title: L10n.t("通知与音效", "Notifications & Sound"),
                                    icon: "bell",
                                    trailing: notificationsEnabled ? freqLabel : L10n.t("已关闭", "Off"),
                                    palette: p
                                ) {
                                    path.append(.notifications)
                                }
                                .id("notifications")
                                .background(highlightBg("notifications", palette: p))
                            }

                            // 2. Models & Safety
                            let toolPermLabel: String = {
                                switch localToolPermission {
                                case "always": return L10n.t("始终允许", "Always")
                                case "never": return L10n.t("禁止", "Never")
                                default: return L10n.t("每次询问", "Ask")
                                }
                            }()
                            sectionLabel(L10n.t("模型与安全", "Models & Safety"), palette: p)
                            RokBotCardGroup {
                                if isAdminRole {
                                    navRow(
                                        title: L10n.t("默认模型", "Default Model"),
                                        icon: "cpu",
                                        palette: p
                                    ) {
                                        path.append(.models)
                                    }
                                    .id("model")
                                    .background(highlightBg("model", palette: p))

                                    RokBotDivider()
                                }

                                navRow(title: L10n.t("用量统计", "Usage"), icon: "chart.bar.fill", palette: p) {
                                    path.append(.usage)
                                }
                                .id("usage")
                                .background(highlightBg("usage", palette: p))

                                if isAdminRole {
                                    RokBotDivider()

                                    navRow(
                                        title: L10n.t("自动审查", "Auto Review"),
                                        icon: "checkmark.shield",
                                        trailing: autoReviewEnabled ? "\(L10n.t("开", "On")) · \(toolPermLabel)" : L10n.t("关", "Off"),
                                        palette: p
                                    ) {
                                        path.append(.autoReview)
                                    }
                                    .id("auto-review")
                                    .background(highlightBg("auto-review", palette: p))
                                }

                                RokBotDivider()

                                navSubtitleRow(
                                    title: L10n.t("密钥保险库", "Vault Secrets"),
                                    subtitle: L10n.t("加密环境变量与全局 / Bot 密钥", "Encrypted env vars & global/Bot secrets"),
                                    icon: "key.fill",
                                    palette: p
                                ) {
                                    path.append(.vault)
                                }
                                .id("vault")
                                .background(highlightBg("vault", palette: p))
                            }

                            // 3. Extensions
                            sectionLabel(L10n.t("扩展与能力", "Extensions"), palette: p)
                            RokBotCardGroup {
                                if isAdminRole {
                                    navSubtitleRow(
                                        title: L10n.t("插件市场与扩展", "Plugins & Marketplace"),
                                        subtitle: L10n.t("UI 主题、扩展槽位与自定义插件工坊", "UI themes, slot extensions & custom studio"),
                                        icon: "puzzlepiece.extension.fill",
                                        palette: p
                                    ) {
                                        path.append(.plugins)
                                    }
                                    .id("plugins")
                                    .background(highlightBg("plugins", palette: p))

                                    RokBotDivider()

                                    navSubtitleRow(
                                        title: L10n.t("连接应用", "Connect apps"),
                                        subtitle: L10n.t("MCP、CUA 桌面操控与 OAuth 连接器", "MCP, Desktop CUA & OAuth connectors"),
                                        icon: "point.3.connected.trianglepath.dotted",
                                        palette: p
                                    ) {
                                        path.append(.connectors)
                                    }
                                    .id("connectors")
                                    .background(highlightBg("connectors", palette: p))

                                    RokBotDivider()
                                }

                                navRow(title: L10n.t("Bot 的电脑", "Bot computer"), icon: "laptopcomputer", palette: p) {
                                    path.append(.computers)
                                }
                                .id("computers")
                                .background(highlightBg("computers", palette: p))
                            }

                            // 4. System & Data
                            sectionLabel(L10n.t("系统与数据", "System & Data"), palette: p)
                            RokBotCardGroup {
                                navSubtitleRow(
                                    title: L10n.t("长期记忆", "Memory"),
                                    subtitle: L10n.t("共享用户画像、自动提炼条目与归档", "Shared user memory, extracted items & archive"),
                                    icon: "brain.head.profile",
                                    palette: p
                                ) {
                                    path.append(.memory)
                                }
                                .id("memory")
                                .background(highlightBg("memory", palette: p))

                                RokBotDivider()

                                if isAdminRole {
                                    navRow(title: L10n.t("数据与迁移", "Data & Migration"), icon: "square.and.arrow.down", palette: p) {
                                        path.append(.migrate)
                                    }
                                    .id("migrate")
                                    .background(highlightBg("migrate", palette: p))

                                    RokBotDivider()
                                }

                                navRow(title: L10n.t("资料库", "Library"), icon: "folder", palette: p) {
                                    path.append(.library)
                                }
                                .id("library")
                                .background(highlightBg("library", palette: p))

                                RokBotDivider()

                                navRow(title: L10n.t("上下文总览", "Context"), icon: "square.stack.3d.up", palette: p) {
                                    path.append(.context)
                                }
                                .id("context")
                                .background(highlightBg("context", palette: p))

                                RokBotDivider()

                                navRow(
                                    title: L10n.t("时区", "Time zone"),
                                    icon: "globe",
                                    trailing: autoTimeZone ? L10n.t("自动", "Auto") : (vm.hostSettings.userTimeZone ?? TimeZone.current.identifier),
                                    palette: p
                                ) {
                                    path.append(.timezone)
                                }
                                .id("timezone")
                                .background(highlightBg("timezone", palette: p))

                                RokBotDivider()

                                navRow(title: L10n.t("运行诊断", "Run Diagnostics"), icon: "waveform.path.ecg", palette: p) {
                                    path.append(.diagnostics)
                                }
                                .id("diagnostics")
                                .background(highlightBg("diagnostics", palette: p))

                                RokBotDivider()

                                navRow(title: L10n.t("更新", "Updates"), icon: "arrow.down.circle", palette: p) {
                                    path.append(.updates)
                                }
                                .id("updates")
                                .background(highlightBg("updates", palette: p))

                                RokBotDivider()

                                navRow(title: L10n.t("关于", "About"), icon: "info.circle", palette: p) {
                                    path.append(.about)
                                }
                                .id("about")
                                .background(highlightBg("about", palette: p))
                            }

                            RokBotCardGroup {
                                Button {
                                    showSignOutConfirm = true
                                } label: {
                                    HStack(spacing: 12) {
                                        Image(systemName: "rectangle.portrait.and.arrow.right")
                                            .font(.system(size: 16))
                                            .foregroundStyle(p.danger)
                                            .frame(width: 22)
                                        Text(L10n.t("退出登录", "Sign out"))
                                            .font(.system(size: RokBotType.navRowSize, weight: .medium))
                                            .foregroundStyle(p.danger)
                                        Spacer()
                                    }
                                    .padding(.horizontal, 16)
                                    .frame(minHeight: RokBotSize.rowMin)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        .padding(.horizontal, 16)
                        .padding(.bottom, 32)
                    }
                    .onAppear {
                        let rawDest = session.settingsDeepLinkDestination
                        session.settingsDeepLinkDestination = nil
                        if let rawDest {
                            if rawDest == "accountSwitcher" {
                                showAccountSwitcher = true
                            } else if rawDest == "signOut" {
                                showSignOutConfirm = true
                            } else if let targetPage = SettingsPage(rawValue: rawDest), path.last != targetPage {
                                path.append(targetPage)
                            }
                        }
                        if let rawAnchor = session.settingsDeepLinkAnchor {
                            let anchor = Self.resolveScrollAnchor(rawAnchor)
                            highlightedAnchor = anchor
                            withAnimation { proxy.scrollTo(anchor, anchor: .center) }
                            if rawDest == nil && anchor == "diagnostics" && path.isEmpty {
                                path.append(.diagnostics)
                            } else if rawDest == nil && anchor == "vault" && path.isEmpty {
                                path.append(.vault)
                            } else if rawDest == nil && anchor == "memory" && path.isEmpty {
                                path.append(.memory)
                            }
                            Task {
                                try? await Task.sleep(nanoseconds: 1_200_000_000)
                                highlightedAnchor = nil
                                session.settingsDeepLinkAnchor = nil
                            }
                        }
                    }
                }

                // Floating frosted [X] close button over subtle scroll fade (1:1 ref-11-settings.png)
                ZStack(alignment: .topLeading) {
                    LinearGradient(
                        colors: [p.bgPaper, p.bgPaper.opacity(0.86), p.bgPaper.opacity(0)],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                    .frame(height: 72)
                    .allowsHitTesting(false)

                    HStack(spacing: 10) {
                        Button {
                            RokBotHaptics.lightClick()
                            dismiss()
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 20, weight: .semibold))
                                .foregroundStyle(p.textPrimary)
                                .frame(width: 42, height: 42)
                                .rokBotGlassPill(in: Circle(), palette: p, scheme: scheme)
                        }
                        .buttonStyle(.plain)
                        .frame(minWidth: RokBotSize.minTouchTarget, minHeight: RokBotSize.minTouchTarget)
                        .accessibilityLabel(L10n.t("关闭", "Close"))

                        Text(L10n.t("设置", "Settings"))
                            .font(.system(size: 20, weight: .bold))
                            .foregroundStyle(p.textPrimary)

                        Spacer()

                        if session.isVoiceCallPresented && !session.isVoiceCallExpanded {
                            SettingsHiddenCallButtonHost(session: session) {
                                dismiss()
                                session.expandVoiceCall()
                            }
                        }
                    }
                    .padding(.horizontal, RokBotPad.headerHorizontal)
                    .padding(.vertical, RokBotPad.headerVertical)
                }
            }
            .background(p.bgSidebar.ignoresSafeArea())
            .navigationBarHidden(true)
            .task { await loadAllMain() }
            .navigationDestination(for: SettingsPage.self) { page in
                destination(for: page)
                    .enableInteractivePopGesture()
            }
            .sheet(isPresented: $showAccountSignInSheet) {
                PairingView(session: session, isModal: true, startInLoginForm: true) {
                    showAccountSignInSheet = false
                }
            }
            .sheet(isPresented: $showAccountSwitcher) {
                AccountSwitcherSheet(
                    session: session,
                    onOpenAccountProfile: {
                        showAccountSwitcher = false
                        path.append(.account)
                    },
                    onAddAccount: {
                        showAccountSwitcher = false
                        showAccountSignInSheet = true
                    }
                )
                .presentationDetents([.medium, .large])
                .presentationCornerRadius(RokBotRadius.sheet)
            }
            .alert(L10n.t("退出登录？", "Sign out?"), isPresented: $showSignOutConfirm) {
                Button(L10n.t("退出登录", "Sign out"), role: .destructive) {
                    Task {
                        await session.signOut(revokeOnHost: false)
                        dismiss()
                    }
                }
                Button(L10n.t("取消", "Cancel"), role: .cancel) {}
            } message: {
                Text(L10n.t("将退出当前设备会话并返回登录页面。", "Signs out of this device and returns to the Sign In screen."))
            }
            .overlay {
                IncomingCallOverlayHost(session: session)
            }
        }
    }

    private func loadAllMain() async {
        await vm.loadMain()
        if let fetchedProfile = try? await session.http.fetchProfile() {
            profileMeta = fetchedProfile
        }
        autoTimeZone = !vm.hostSettings.userTimeZoneOverride
        autoReviewEnabled = vm.hostSettings.autoReviewEnabled
        localToolPermission = vm.hostSettings.localToolPermission
        highRiskCommandApprovalEnabled = vm.hostSettings.highRiskCommandApprovalEnabled
        notificationsEnabled = vm.hostSettings.notificationsEnabled
        notificationFrequency = vm.notificationSettings.frequency
        LocalNotificationManager.shared.syncFromHost(vm.notificationSettings)
        notificationSound = LocalNotificationManager.shared.selectedSound
        playNotificationSound = LocalNotificationManager.shared.playSound
    }

    private static func resolveScrollAnchor(_ raw: String) -> String {
        switch raw.lowercased() {
        case "streaming", "suggestions": return "input-suggestions"
        case "avatar-style", "language", "haptics", "theme": return "appearance"
        case "widget", "widgets", "widget-style": return "widget-style"
        case "autoreview", "auto-review": return "auto-review"
        case "vault", "secrets", "vault-secrets": return "vault"
        case "memory", "shared-memory": return "memory"
        case "models": return "model"
        case "proactive": return "proactive-interaction"
        case "tasks": return "task-progress"
        case "notification-sound", "sound", "push": return "notifications"
        default: return raw.lowercased()
        }
    }

    @ViewBuilder
    private func destination(for page: SettingsPage) -> some View {
        switch page {
        case .account:
            AccountProfileView(
                vm: vm,
                session: session,
                initialProfile: profileMeta,
                onOpenConnection: { path.append(.connection) }
            ) { updated in
                profileMeta = updated
            }
        case .usage:
            UsageReportView(session: session, initialAgentId: nil) {
                if !path.isEmpty { path.removeLast() }
            }
            .navigationBarBackButtonHidden(true)
        case .autoReview:
            AutoReviewSettingsView(
                vm: vm,
                session: session,
                autoReviewEnabled: $autoReviewEnabled,
                localToolPermission: $localToolPermission,
                highRiskCommandApprovalEnabled: $highRiskCommandApprovalEnabled,
                isAdminRole: isAdminRole
            )
        case .vault:
            VaultSecretsView(session: session)
        case .memory:
            SharedMemorySettingsView(session: session)
        case .plugins: PluginMarketplaceView(session: session, embeddedInNavigation: true, onOpenComputers: { path.append(.computers) })
        case .connectors: ConnectorsView(session: session, embeddedInNavigation: true, onOpenComputers: { path.append(.computers) })
        case .avatarStyle: AvatarStyleView(session: session)
        case .widgetStyle: WidgetStyleSettingsView(session: session)
        case .computers: ComputersSettingsView(vm: vm, session: session)
        case .timezone: TimezoneSettingsView(session: session, autoTimeZone: $autoTimeZone) { await loadAllMain() }
        case .library: GlobalLibrarySettingsView(session: session)
        case .context: GlobalContextSettingsView(vm: vm, session: session)
        case .migrate: MigrateSettingsView(session: session)
        case .models: ModelsSettingsView(vm: vm, session: session)
        case .suggestions: InputSuggestionsView(session: session)
        case .proactive:
            RokBotProactiveSettingsView(
                session: session,
                onOpenModels: { path.append(.models) }
            )
        case .taskProgress: TaskProgressBoardView(session: session)
        case .notifications:
            NotificationSoundsView(
                session: session,
                notificationsEnabled: $notificationsEnabled,
                notificationFrequency: $notificationFrequency,
                selectedSound: $notificationSound,
                playSound: $playNotificationSound
            )
        case .appearance:
            AppearanceSettingsView(
                session: session,
                onOpenAvatarStyle: { path.append(.avatarStyle) },
                onOpenLanguage: { path.append(.language) },
                onOpenHaptics: { path.append(.haptics) }
            )
        case .language: LanguageSettingsView(session: session)
        case .haptics: HapticsSettingsView(session: session)
        case .connection: ConnectionSettingsView(session: session, onOpenDiagnostics: { path.append(.diagnostics) }) { dismiss() }
        case .diagnostics: DiagnosticsSettingsView(session: session)
        case .updates: UpdatesSettingsView(session: session)
        case .about: AboutSettingsView(session: session, onReplayOnboarding: { dismiss() })
        }
    }

    private func highlightBg(_ anchor: String, palette p: RokBotPalette) -> Color {
        highlightedAnchor == anchor ? p.accent.opacity(0.08) : Color.clear
    }

    private func errorBanner(_ message: String, palette p: RokBotPalette, onDismiss: @escaping () -> Void) -> some View {
        HStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill")
                .foregroundStyle(p.danger)
            Text(message)
                .font(.system(size: 13))
                .foregroundStyle(p.textPrimary)
                .frame(maxWidth: .infinity, alignment: .leading)
            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .bold))
                    .foregroundStyle(p.textSecondary)
            }
            .buttonStyle(.plain)
        }
        .padding(12)
        .background(p.danger.opacity(scheme == .dark ? 0.18 : 0.09))
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: 14, style: .continuous)
                .stroke(p.danger.opacity(0.35), lineWidth: 1)
        )
    }

    private func sectionLabel(_ title: String, palette p: RokBotPalette) -> some View {
        Text(title)
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(p.textMuted)
            .padding(.leading, 8)
            .padding(.top, 4)
    }

    private func navRow(
        title: String,
        icon: String? = nil,
        trailing: String? = nil,
        trailingIcon: String? = nil,
        palette p: RokBotPalette,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            RokBotHaptics.lightClick()
            action()
        } label: {
            HStack(spacing: 12) {
                if let icon {
                    Image(systemName: icon)
                        .font(.system(size: 21))
                        .foregroundStyle(p.textPrimary)
                        .frame(width: 26)
                }
                Text(title)
                    .font(.system(size: 16.5))
                    .foregroundStyle(p.textPrimary)
                Spacer()
                if let trailing, !trailing.isEmpty {
                    Text(trailing)
                        .font(.system(size: 14))
                        .foregroundStyle(p.textSecondary)
                }
                if let trailingIcon {
                    Image(systemName: trailingIcon)
                        .font(.system(size: 14))
                        .foregroundStyle(p.textMuted)
                } else {
                    ChevronGlyph()
                }
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 56)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func navSubtitleRow(
        title: String,
        subtitle: String,
        icon: String,
        palette p: RokBotPalette,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            RokBotHaptics.lightClick()
            action()
        } label: {
            HStack(spacing: 12) {
                Image(systemName: icon)
                    .font(.system(size: 21))
                    .foregroundStyle(p.textPrimary)
                    .frame(width: 26)
                VStack(alignment: .leading, spacing: 3) {
                    Text(title)
                        .font(.system(size: 16.5))
                        .foregroundStyle(p.textPrimary)
                    Text(subtitle)
                        .font(.system(size: 13.5))
                        .foregroundStyle(p.textSecondary)
                        .lineLimit(2)
                }
                Spacer()
                ChevronGlyph()
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 13)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Native Monochrome InputSuggestionsView (1:1 r7-android-input-suggestions.png)

private struct InputSuggestionsView: View {
    let session: AppSessionViewModel

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var settings: SuggestionSettings = SuggestionSettings()
    @State private var isSyncing = false
    @State private var isMutating = false
    @State private var offlineError: String? = nil
    @State private var mutationError: String? = nil

    @State private var newPhraseText = ""
    @State private var inlineEditingId: String? = nil
    @State private var editDraft = ""
    @State private var isReordering = false
    @State private var undoToast: (phrase: QuickPhrase, index: Int)? = nil
    @State private var undoDismissTask: Task<Void, Never>? = nil
    @State private var showClearHabitsConfirm = false

    private var cacheKey: String {
        let hostId = session.hostProfile?.hostId ?? "default"
        return "rokbot.suggestionSettings.cache.v2.\(hostId)"
    }

    private var writesEnabled: Bool {
        offlineError == nil && !isMutating
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        VStack(spacing: 0) {
            // Header: [ < Back | "Input Suggestions" | Refresh ]
            HStack(spacing: 12) {
                CircleIconButton(systemName: "chevron.left", accessibilityLabel: L10n.t("返回", "Back")) {
                    dismiss()
                }
                Text(L10n.t("对话与流式", "Chat & Streaming"))
                    .font(.system(size: RokBotType.headerTitleSize, weight: RokBotType.headerTitleWeight))
                    .foregroundStyle(p.textPrimary)
                Spacer()
                if isSyncing {
                    ProgressView()
                        .tint(p.textPrimary)
                        .frame(width: RokBotSize.circleButton, height: RokBotSize.circleButton)
                } else {
                    CircleIconButton(systemName: "arrow.clockwise", accessibilityLabel: L10n.t("刷新", "Refresh")) {
                        Task { await loadSettings() }
                    }
                }
            }
            .padding(.horizontal, RokBotPad.headerHorizontal)
            .padding(.vertical, RokBotPad.headerVertical)

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    // Offline Retry Banner
                    if let offlineError {
                        HStack(spacing: 10) {
                            Image(systemName: "icloud.slash")
                                .font(.system(size: 18))
                                .foregroundStyle(p.danger)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(L10n.t("无法连接 Host（显示缓存）", "Host unreachable (cached)"))
                                    .font(.system(size: 13.5, weight: .semibold))
                                    .foregroundStyle(p.textPrimary)
                                Text(offlineError)
                                    .font(.system(size: 12))
                                    .foregroundStyle(p.textSecondary)
                                    .lineLimit(2)
                            }
                            Spacer()
                            Button {
                                Task { await loadSettings() }
                            } label: {
                                Text(L10n.t("重试", "Retry"))
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .foregroundStyle(p.accentText)
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 7)
                                    .background(p.accent)
                                    .clipShape(Capsule())
                            }
                            .buttonStyle(.plain)
                            .disabled(isSyncing)
                        }
                        .padding(14)
                        .background(p.danger.opacity(scheme == .dark ? 0.16 : 0.08))
                        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous)
                                .stroke(p.danger.opacity(0.35), lineWidth: 1)
                        )
                    }

                    if let mutationError {
                        HStack(spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(p.danger)
                            Text(mutationError)
                                .font(.system(size: 13))
                                .foregroundStyle(p.textPrimary)
                            Spacer()
                            Button { self.mutationError = nil } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 12, weight: .bold))
                                    .foregroundStyle(p.textSecondary)
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(12)
                        .background(p.danger.opacity(scheme == .dark ? 0.16 : 0.08))
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    // Section 0: Chat Replies (Streaming)
                    sectionTitle(L10n.t("对话回复", "Chat Replies"), palette: p)
                    RokBotCardGroup {
                        HStack(spacing: 12) {
                            Image(systemName: "text.word.spacing")
                                .font(.system(size: 16))
                                .foregroundStyle(p.textPrimary)
                                .frame(width: 22)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(L10n.t("流式回答", "Streaming replies"))
                                    .font(.system(size: RokBotType.navRowSize))
                                    .foregroundStyle(p.textPrimary)
                                Text(L10n.t("开启后边生成边显示，关闭则完成后一次性展示（默认关闭）", "Stream replies live as they generate (default off)"))
                                    .font(.system(size: 13))
                                    .foregroundStyle(p.textSecondary)
                            }
                            Spacer()
                            Toggle("", isOn: Binding(
                                get: { session.streamingReplies },
                                set: { enabled in session.setStreamingReplies(enabled) }
                            ))
                            .labelsHidden()
                            .toggleStyle(RokBotMonochromeToggleStyle())
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)
                    }

                    // Section 1: Switches (1:1 r7-android-input-suggestions.png)
                    sectionTitle(L10n.t("开关", "Switches"), palette: p)
                    RokBotCardGroup {
                        suggestionToggleRow(
                            title: L10n.t("输入建议", "Input Suggestions"),
                            subtitle: L10n.t("输入框聚焦时显示常用语与智能建议（自定义常用语点击直接发送，AI 建议点击填入编辑）", "Show quick phrases and smart replies on focus (quick phrases send on tap; AI suggestions fill input)"),
                            isOn: Binding(
                                get: { settings.enabled },
                                set: { next in
                                    var optimistic = settings
                                    optimistic.enabled = next
                                    Task { await mutateSettings(optimistic: optimistic) { try await session.http.updateSuggestionSettings(enabled: next) } }
                                }
                            ),
                            enabled: writesEnabled,
                            dimmed: false,
                            palette: p
                        )
                        RokBotDivider()
                        VStack(alignment: .leading, spacing: 8) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(L10n.t("展示样式", "Display style"))
                                    .font(.system(size: 15, weight: .medium))
                                    .foregroundStyle(p.textPrimary)
                                Text(L10n.t("默认横滑胶囊条（不遮挡对话），也可切换为向上轻量弹框", "Default horizontal scrollable pill strip (non-blocking), or switch to an upward popover list"))
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(p.textSecondary)
                            }
                            Picker(
                                L10n.t("展示样式", "Display style"),
                                selection: Binding(
                                    get: { settings.displayStyle == "popover" ? "popover" : "strip" },
                                    set: { next in
                                        var optimistic = settings
                                        optimistic.displayStyle = next
                                        Task { await mutateSettings(optimistic: optimistic) { try await session.http.updateSuggestionSettings(displayStyle: next) } }
                                    }
                                )
                            ) {
                                Text(L10n.t("横滑浮条", "Horizontal strip")).tag("strip")
                                Text(L10n.t("向上弹框", "Upward popover")).tag("popover")
                            }
                            .pickerStyle(.segmented)
                            .disabled(!(writesEnabled && settings.enabled))
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)
                        .opacity(settings.enabled ? 1.0 : 0.5)
                        RokBotDivider()
                        suggestionToggleRow(
                            title: L10n.t("AI 生成建议", "AI-Generated Suggestions"),
                            subtitle: L10n.t("根据当前对话上下文由模型自动生成回复建议", "Generate contextual replies from conversation history"),
                            isOn: Binding(
                                get: { settings.aiEnabled },
                                set: { next in
                                    var optimistic = settings
                                    optimistic.aiEnabled = next
                                    Task { await mutateSettings(optimistic: optimistic) { try await session.http.updateSuggestionSettings(aiEnabled: next) } }
                                }
                            ),
                            enabled: writesEnabled && settings.enabled,
                            dimmed: !settings.enabled,
                            palette: p
                        )
                        RokBotDivider()
                        suggestionToggleRow(
                            title: L10n.t("输入补全", "Inline Completion"),
                            subtitle: L10n.t("输入时以灰色文字预测后续内容，点按补全即可采用", "Predict the rest of your message in gray while typing; tap to accept"),
                            isOn: Binding(
                                get: { settings.completionEnabled },
                                set: { next in
                                    var optimistic = settings
                                    optimistic.completionEnabled = next
                                    Task { await mutateSettings(optimistic: optimistic) { try await session.http.updateSuggestionSettings(completionEnabled: next) } }
                                }
                            ),
                            enabled: writesEnabled,
                            dimmed: false,
                            palette: p
                        )
                    }

                    // Section 2: Personalization (BOTH gated on master settings.enabled!)
                    sectionTitle(L10n.t("个性化", "Personalization"), palette: p)
                    RokBotCardGroup {
                        suggestionToggleRow(
                            title: L10n.t("根据习惯学习", "Learn From My Habits"),
                            subtitle: L10n.t("参考你常发的话和点选记录，让建议更像你会说的话；仅保存在你的 Host 上", "Use the messages you often send and the suggestions you pick; stored only on your Host"),
                            isOn: Binding(
                                get: { settings.learningEnabled },
                                set: { next in
                                    var optimistic = settings
                                    optimistic.learningEnabled = next
                                    Task { await mutateSettings(optimistic: optimistic) { try await session.http.updateSuggestionSettings(learningEnabled: next) } }
                                }
                            ),
                            enabled: writesEnabled && settings.enabled,
                            dimmed: !settings.enabled,
                            palette: p
                        )
                        RokBotDivider()
                        suggestionToggleRow(
                            title: L10n.t("本地补全", "Local Completion"),
                            subtitle: L10n.t("输入时匹配常用语和你常发的话，点按填入输入框", "While typing, match quick phrases and your frequent messages; tap to fill the input"),
                            isOn: Binding(
                                get: { settings.localCompletionEnabled },
                                set: { next in
                                    var optimistic = settings
                                    optimistic.localCompletionEnabled = next
                                    Task { await mutateSettings(optimistic: optimistic) { try await session.http.updateSuggestionSettings(localCompletionEnabled: next) } }
                                }
                            ),
                            enabled: writesEnabled && settings.enabled,
                            dimmed: !settings.enabled,
                            palette: p
                        )
                    }

                    // Clear Learned Habits pill button
                    Button {
                        RokBotHaptics.lightClick()
                        showClearHabitsConfirm = true
                    } label: {
                        Text(L10n.t("清空学习记录", "Clear Learned Habits"))
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(writesEnabled ? p.textPrimary : p.textMuted)
                            .padding(.horizontal, 18)
                            .frame(height: 42)
                            .background(p.bgCard)
                            .clipShape(Capsule())
                            .overlay(Capsule().stroke(p.border, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                    .disabled(!writesEnabled)

                    // Section 3: Quick Phrases (1:1 r7-android-input-suggestions.png)
                    sectionTitle(L10n.t("自定义常用语", "Quick Phrases"), palette: p)
                    Text(L10n.t(
                        "常用语显示在 AI 建议之前，在所有设备间同步。空会话仅显示常用语。",
                        "Shown before AI suggestions and synced across devices. Empty chats only show quick phrases."
                    ))
                    .font(.system(size: 13))
                    .foregroundStyle(p.textSecondary)
                    .padding(.horizontal, 4)

                    // Add Quick Phrase input + Add pill button
                    HStack(spacing: 8) {
                        TextField(
                            L10n.t("输入常用语，例如：继续、总结一下", "Add a quick phrase, e.g. Continue"),
                            text: Binding(
                                get: { newPhraseText },
                                set: { newPhraseText = String($0.prefix(maxQuickPhraseLength)) }
                            )
                        )
                        .font(.system(size: 15))
                        .foregroundStyle(p.textPrimary)
                        .disabled(!writesEnabled)
                        .submitLabel(.done)
                        .onSubmit { Task { await addQuickPhrase() } }
                        .padding(.horizontal, 14)
                        .frame(height: 48)
                        .background(p.bgCard)
                        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 16, style: .continuous)
                                .stroke(p.border, lineWidth: 1)
                        )

                        let canAdd = writesEnabled && !newPhraseText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                        Button {
                            Task { await addQuickPhrase() }
                        } label: {
                            Text(L10n.t("添加", "Add"))
                                .font(.system(size: 14, weight: .semibold))
                                .foregroundStyle(canAdd ? p.accentText : p.textMuted)
                                .padding(.horizontal, 18)
                                .frame(height: 48)
                                .background(canAdd ? p.accent : p.border)
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(!canAdd)
                    }

                    // Quick Phrases Card List (Blue ⚡ bolt icon + inline edit + .onMove drag-to-reorder + swipe-to-delete with Undo)
                    HStack {
                        Text(L10n.t("长按或点击排序拖拽调整顺序，左滑可删除", "Drag to reorder or swipe left to delete"))
                            .font(.system(size: 12))
                            .foregroundStyle(p.textMuted)
                        Spacer()
                        if settings.quickPhrases.count > 1 {
                            Button {
                                RokBotHaptics.tick()
                                withAnimation(.easeInOut(duration: 0.18)) {
                                    isReordering.toggle()
                                }
                            } label: {
                                Text(isReordering ? L10n.t("完成排序", "Done") : L10n.t("拖拽排序", "Reorder"))
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .foregroundStyle(p.textPrimary)
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .padding(.horizontal, 4)

                    if settings.quickPhrases.isEmpty {
                        RokBotCardGroup {
                            Text(L10n.t("暂未添加常用语", "No quick phrases yet"))
                                .font(.system(size: 13.5))
                                .foregroundStyle(p.textMuted)
                                .frame(maxWidth: .infinity)
                                .padding(.vertical, 22)
                        }
                    } else {
                        List {
                            ForEach(settings.quickPhrases) { phrase in
                                let isInlineEditing = inlineEditingId == phrase.id
                                HStack(spacing: 8) {
                                    Image(systemName: "bolt.fill")
                                        .font(.system(size: 14))
                                        .foregroundStyle(p.textPrimary)
                                        .frame(width: 20)

                                    if isInlineEditing {
                                        TextField(
                                            L10n.t("常用语内容", "Quick phrase"),
                                            text: Binding(
                                                get: { editDraft },
                                                set: { editDraft = String($0.prefix(maxQuickPhraseLength)) }
                                            )
                                        )
                                        .font(.system(size: 14.5))
                                        .foregroundStyle(p.textPrimary)
                                        .submitLabel(.done)
                                        .onSubmit {
                                            Task { await saveEditedPhrase(phrase) }
                                        }

                                        Button {
                                            Task { await saveEditedPhrase(phrase) }
                                        } label: {
                                            Image(systemName: "checkmark.circle.fill")
                                                .font(.system(size: 20))
                                                .foregroundStyle(p.success)
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(isMutating || editDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)

                                        Button {
                                            RokBotHaptics.tick()
                                            inlineEditingId = nil
                                            editDraft = ""
                                        } label: {
                                            Image(systemName: "xmark.circle.fill")
                                                .font(.system(size: 20))
                                                .foregroundStyle(p.textMuted)
                                        }
                                        .buttonStyle(.plain)
                                    } else {
                                        Text(phrase.text)
                                            .font(.system(size: 14.5))
                                            .foregroundStyle(p.textPrimary)
                                            .lineLimit(2)
                                            .frame(maxWidth: .infinity, alignment: .leading)
                                            .contentShape(Rectangle())
                                            .onTapGesture {
                                                guard writesEnabled else { return }
                                                RokBotHaptics.lightClick()
                                                editDraft = phrase.text
                                                inlineEditingId = phrase.id
                                            }

                                        Button {
                                            RokBotHaptics.lightClick()
                                            editDraft = phrase.text
                                            inlineEditingId = phrase.id
                                        } label: {
                                            Image(systemName: "pencil")
                                                .font(.system(size: 14, weight: .medium))
                                                .foregroundStyle(p.textPrimary.opacity(writesEnabled ? 1.0 : 0.35))
                                                .frame(width: 34, height: 38)
                                        }
                                        .buttonStyle(.plain)
                                        .disabled(!writesEnabled)
                                        .accessibilityLabel(L10n.t("编辑", "Edit"))
                                    }
                                }
                                .listRowBackground(p.bgCard)
                                .listRowSeparatorTint(p.border)
                                .swipeActions(edge: .trailing, allowsFullSwipe: true) {
                                    Button(role: .destructive) {
                                        Task { await deletePhraseWithUndo(phrase) }
                                    } label: {
                                        Label(L10n.t("删除", "Delete"), systemImage: "trash")
                                    }
                                    .disabled(!writesEnabled)
                                }
                            }
                            .onMove { source, destination in
                                Task { await movePhrases(from: source, to: destination) }
                            }
                        }
                        .listStyle(.plain)
                        .scrollContentBackground(.hidden)
                        .scrollDisabled(true)
                        .environment(\.editMode, .constant(isReordering ? .active : .inactive))
                        .frame(height: CGFloat(max(1, settings.quickPhrases.count)) * 56.0)
                        .background(p.bgCard)
                        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous)
                                .stroke(p.border, lineWidth: RokBotSize.border)
                        )
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, undoToast != nil ? 84 : 32)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .overlay(alignment: .bottom) {
            if let undo = undoToast {
                HStack(spacing: 12) {
                    Text(L10n.t("已删除「\(undo.phrase.text)」", "Deleted \"\(undo.phrase.text)\""))
                        .font(.system(size: 13.5, weight: .medium))
                        .foregroundStyle(p.accentText)
                        .lineLimit(1)
                    Spacer()
                    Button {
                        Task { await restoreDeletedPhrase(undo) }
                    } label: {
                        Text(L10n.t("撤销", "Undo"))
                            .font(.system(size: 13.5, weight: .bold))
                            .foregroundStyle(p.textPrimary)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 5)
                            .background(p.bgCard)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 11)
                .background(p.accent)
                .clipShape(Capsule())
                .shadow(color: p.shadowAmbient, radius: 10, y: 4)
                .padding(.horizontal, 16)
                .padding(.bottom, 16)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.easeInOut(duration: 0.2), value: undoToast?.phrase.id)
        .background(p.bgPaper.ignoresSafeArea())
        .navigationBarBackButtonHidden(true)
        .enableInteractivePopGesture()
        .onAppear { loadCachedSettings() }
        .task { await loadSettings() }
        .alert(L10n.t("清空学习记录？", "Clear Learned Habits?"), isPresented: $showClearHabitsConfirm) {
            Button(L10n.t("清空", "Clear"), role: .destructive) {
                Task { await clearHabits() }
            }
            Button(L10n.t("取消", "Cancel"), role: .cancel) {}
        } message: {
            Text(L10n.t(
                "将删除 Host 上为每个 Bot 学到的常用说法和点选记录，常用语不受影响。",
                "Deletes the habits and pick history learned for every Bot on your Host. Quick phrases are kept."
            ))
        }
    }

    private func sectionTitle(_ title: String, palette p: RokBotPalette) -> some View {
        Text(title)
            .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
            .foregroundStyle(p.textSecondary)
            .padding(.leading, 6)
            .padding(.top, 2)
    }

    private func suggestionToggleRow(
        title: String,
        subtitle: String,
        isOn: Binding<Bool>,
        enabled: Bool,
        dimmed: Bool,
        palette p: RokBotPalette
    ) -> some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(.system(size: RokBotType.navRowSize))
                    .foregroundStyle(p.textPrimary)
                Text(subtitle)
                    .font(.system(size: 13))
                    .foregroundStyle(p.textSecondary)
            }
            .opacity(dimmed ? 0.45 : 1.0)
            Spacer()
            Toggle("", isOn: isOn)
                .labelsHidden()
                .toggleStyle(RokBotMonochromeToggleStyle())
                .disabled(!enabled)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private func loadCachedSettings() {
        guard let data = UserDefaults.standard.data(forKey: cacheKey),
              let decoded = try? JSONDecoder().decode(SuggestionSettings.self, from: data) else {
            return
        }
        settings = decoded
    }

    private func persistCachedSettings(_ value: SuggestionSettings) {
        if let data = try? JSONEncoder().encode(value) {
            UserDefaults.standard.set(data, forKey: cacheKey)
        }
        NotificationCenter.default.post(name: .rokbotSuggestionSettingsDidUpdate, object: value)
    }

    private func loadSettings() async {
        guard !isSyncing else { return }
        isSyncing = true
        defer { isSyncing = false }
        do {
            let fresh = try await session.http.fetchSuggestionSettings()
            settings = fresh
            persistCachedSettings(fresh)
            offlineError = nil
        } catch {
            offlineError = error.localizedDescription
        }
    }

    private func mutateSettings(
        optimistic: SuggestionSettings,
        call: () async throws -> SuggestionSettings
    ) async {
        let previous = settings
        settings = optimistic
        isMutating = true
        mutationError = nil
        defer { isMutating = false }
        do {
            let updated = try await call()
            settings = updated
            persistCachedSettings(updated)
            offlineError = nil
        } catch {
            settings = previous
            RokBotHaptics.reject()
            let msg = L10n.t("保存失败：\(error.localizedDescription)", "Save failed: \(error.localizedDescription)")
            mutationError = msg
            session.showToast(msg)
        }
    }

    private func normalizePhraseInput(_ raw: String) -> String {
        let collapsed = raw.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
        return String(collapsed.prefix(maxQuickPhraseLength))
    }

    private func addQuickPhrase() async {
        let cleaned = normalizePhraseInput(newPhraseText)
        guard !cleaned.isEmpty, writesEnabled else { return }
        isMutating = true
        mutationError = nil
        defer { isMutating = false }
        do {
            let res = try await session.http.addQuickPhraseResponse(text: cleaned)
            RokBotHaptics.confirm()
            newPhraseText = ""
            settings.quickPhrases = res.quickPhrases
            settings.updatedAt = res.updatedAt
            persistCachedSettings(settings)
        } catch {
            RokBotHaptics.reject()
            let msg = L10n.t("添加失败：\(error.localizedDescription)", "Add failed: \(error.localizedDescription)")
            mutationError = msg
            session.showToast(msg)
        }
    }

    private func saveEditedPhrase(_ phrase: QuickPhrase) async {
        let cleaned = normalizePhraseInput(editDraft)
        guard !cleaned.isEmpty else { return }
        if cleaned == phrase.text {
            inlineEditingId = nil
            editDraft = ""
            return
        }
        isMutating = true
        mutationError = nil
        defer { isMutating = false }
        do {
            let res = try await session.http.updateQuickPhrase(id: phrase.id, text: cleaned)
            RokBotHaptics.confirm()
            inlineEditingId = nil
            editDraft = ""
            settings.quickPhrases = res.quickPhrases
            settings.updatedAt = res.updatedAt
            persistCachedSettings(settings)
        } catch {
            RokBotHaptics.reject()
            let msg = L10n.t("更新失败：\(error.localizedDescription)", "Update failed: \(error.localizedDescription)")
            mutationError = msg
            session.showToast(msg)
        }
    }

    private func movePhrases(from source: IndexSet, to destination: Int) async {
        guard writesEnabled else { return }
        let previous = settings
        var reordered = settings.quickPhrases
        reordered.move(fromOffsets: source, toOffset: destination)
        settings.quickPhrases = reordered
        isMutating = true
        mutationError = nil
        RokBotHaptics.tick()
        defer { isMutating = false }
        do {
            let res = try await session.http.reorderQuickPhrases(ids: reordered.map(\.id))
            if !res.quickPhrases.isEmpty {
                settings.quickPhrases = res.quickPhrases
            }
            settings.updatedAt = res.updatedAt
            persistCachedSettings(settings)
        } catch {
            settings = previous
            RokBotHaptics.reject()
            let msg = L10n.t("排序失败：\(error.localizedDescription)", "Reorder failed: \(error.localizedDescription)")
            mutationError = msg
            session.showToast(msg)
        }
    }

    private func deletePhraseWithUndo(_ phrase: QuickPhrase) async {
        guard writesEnabled,
              let idx = settings.quickPhrases.firstIndex(where: { $0.id == phrase.id }) else { return }
        let previous = settings
        settings.quickPhrases.remove(at: idx)
        if inlineEditingId == phrase.id {
            inlineEditingId = nil
            editDraft = ""
        }
        isMutating = true
        mutationError = nil
        defer { isMutating = false }
        do {
            let res = try await session.http.deleteQuickPhraseResponse(id: phrase.id)
            RokBotHaptics.confirm()
            if !res.quickPhrases.isEmpty || previous.quickPhrases.count <= 1 {
                settings.quickPhrases = res.quickPhrases
            }
            settings.updatedAt = res.updatedAt
            persistCachedSettings(settings)

            undoDismissTask?.cancel()
            undoToast = (phrase, idx)
            undoDismissTask = Task {
                try? await Task.sleep(for: .seconds(4))
                if !Task.isCancelled {
                    undoToast = nil
                }
            }
        } catch {
            settings = previous
            RokBotHaptics.reject()
            let msg = L10n.t("删除失败：\(error.localizedDescription)", "Delete failed: \(error.localizedDescription)")
            mutationError = msg
            session.showToast(msg)
        }
    }

    private func restoreDeletedPhrase(_ undo: (phrase: QuickPhrase, index: Int)) async {
        undoDismissTask?.cancel()
        undoToast = nil
        isMutating = true
        mutationError = nil
        defer { isMutating = false }
        do {
            let res = try await session.http.addQuickPhraseResponse(text: undo.phrase.text)
            var current = res.quickPhrases
            if let added = current.last, undo.index < current.count - 1 {
                current.removeLast()
                current.insert(added, at: max(0, min(undo.index, current.count)))
                let reordered = try await session.http.reorderQuickPhrases(ids: current.map(\.id))
                settings.quickPhrases = reordered.quickPhrases.isEmpty ? current : reordered.quickPhrases
                settings.updatedAt = reordered.updatedAt
            } else {
                settings.quickPhrases = current
                settings.updatedAt = res.updatedAt
            }
            persistCachedSettings(settings)
            RokBotHaptics.confirm()
        } catch {
            RokBotHaptics.reject()
            session.showToast(error.localizedDescription)
        }
    }

    private func clearHabits() async {
        isMutating = true
        mutationError = nil
        defer { isMutating = false }
        do {
            try await session.http.clearSuggestionHabits()
            RokBotHaptics.confirm()
            session.showToast(L10n.t("已清空学习记录", "Learned habits cleared"))
        } catch {
            RokBotHaptics.reject()
            let msg = L10n.t("清空失败：\(error.localizedDescription)", "Clear failed: \(error.localizedDescription)")
            mutationError = msg
            session.showToast(msg)
        }
    }
}

// MARK: - Native AccountProfileView & Shared ChangePasswordSheet

private struct AccountProfileView: View {
    @Bindable var vm: SettingsViewModel
    let session: AppSessionViewModel
    let initialProfile: ProfileResponse?
    var onOpenConnection: (() -> Void)? = nil
    let onProfileUpdated: (ProfileResponse) -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var displayName: String = ""
    @State private var avatarDataUrl: String? = nil
    @State private var username: String = ""
    @State private var role: String = ""
    @State private var hostName: String = ""

    @State private var uploadingAvatar = false
    @State private var savingName = false
    @State private var errorMessage: String? = nil

    private enum PendingPhotoPickerAction {
        case camera
        case photoLibrary
    }

    @State private var showPhotoSheet = false
    @State private var pendingPhotoAction: PendingPhotoPickerAction? = nil
    @State private var showPhotoPicker = false
    @State private var pickerItem: PhotosPickerItem? = nil
    @State private var showCameraPicker = false
    @State private var pendingCropImage: UIImage? = nil
    @State private var showAdjustPhotoSheet = false
    @State private var showChangePassword = false

    private var hasAvatar: Bool {
        avatarDataUrl?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
    }

    private var effectiveAvatarLabel: String {
        if !displayName.isEmpty { return displayName }
        if !username.isEmpty { return username }
        return "RokBot"
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        VStack(spacing: 0) {
            // Header
            HStack(spacing: 12) {
                CircleIconButton(systemName: "chevron.left", accessibilityLabel: L10n.t("返回", "Back")) {
                    dismiss()
                }
                Text(L10n.t("账号与安全", "Account & Security"))
                    .font(.system(size: RokBotType.headerTitleSize, weight: RokBotType.headerTitleWeight))
                    .foregroundStyle(p.textPrimary)
                Spacer()
            }
            .padding(.horizontal, RokBotPad.headerHorizontal)
            .padding(.vertical, RokBotPad.headerVertical)

            ScrollView {
                VStack(spacing: 16) {
                    // Centered 88pt avatar with bottom-right pencil badge + upload spinner
                    Button {
                        RokBotHaptics.tick()
                        showPhotoSheet = true
                    } label: {
                        ZStack(alignment: .bottomTrailing) {
                            ZStack {
                                UserProfileAvatarView(
                                    name: effectiveAvatarLabel,
                                    dataUrl: avatarDataUrl,
                                    size: 88
                                )
                                if uploadingAvatar {
                                    Circle()
                                        .fill(Color.black.opacity(0.45))
                                        .frame(width: 88, height: 88)
                                    ProgressView().tint(.white)
                                }
                            }
                            Image(systemName: "pencil")
                                .font(.system(size: 13, weight: .bold))
                                .foregroundStyle(p.accentText)
                                .frame(width: 30, height: 30)
                                .background(Circle().fill(p.accent))
                                .overlay(Circle().stroke(p.bgPaper, lineWidth: 2))
                        }
                    }
                    .buttonStyle(.plain)
                    .disabled(uploadingAvatar)
                    .padding(.top, 10)
                    .accessibilityLabel(L10n.t("更换头像", "Change profile photo"))

                    Text(L10n.t("点击头像更换照片", "Tap avatar to change photo"))
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.textSecondary)

                    // Identity metadata: @username + Admin/Member pill + Host
                    if !username.isEmpty || !role.isEmpty {
                        HStack(spacing: 8) {
                            if !username.isEmpty {
                                Text("@\(username)")
                                    .font(.system(size: 13.5, weight: .medium))
                                    .foregroundStyle(p.textSecondary)
                            }
                            if !role.isEmpty {
                                let isAdmin = role.lowercased() == "admin"
                                Text(isAdmin ? L10n.t("管理员", "Admin") : L10n.t("成员", "Member"))
                                    .font(.system(size: 11.5, weight: .semibold))
                                    .foregroundStyle(p.textPrimary)
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 3)
                                    .background(isAdmin ? p.accent.opacity(0.12) : p.bgSurface2)
                                    .clipShape(Capsule())
                                    .overlay(Capsule().stroke(p.border, lineWidth: 1))
                            }
                        }
                    }

                    if !hostName.isEmpty {
                        Text(hostName)
                            .font(.system(size: 12))
                            .foregroundStyle(p.textMuted)
                            .lineLimit(1)
                    }

                    if let errorMessage {
                        Text(errorMessage)
                            .font(.system(size: 13))
                            .foregroundStyle(p.danger)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(12)
                            .background(p.danger.opacity(0.1))
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    // Display Name Card
                    VStack(alignment: .leading, spacing: 8) {
                        Text(L10n.t("显示名称", "Display Name"))
                            .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
                            .foregroundStyle(p.textSecondary)
                            .padding(.leading, 6)

                        RokBotCardGroup {
                            VStack(spacing: 12) {
                                TextField(
                                    L10n.t("输入显示名称", "Enter display name"),
                                    text: Binding(
                                        get: { displayName },
                                        set: { displayName = String($0.prefix(60)) }
                                    )
                                )
                                .font(.system(size: 15))
                                .foregroundStyle(p.textPrimary)
                                .disabled(savingName)
                                .padding(.horizontal, 14)
                                .frame(height: 46)
                                .background(p.bgSurface2)
                                .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.input, style: .continuous))

                                let canSave = !savingName && !displayName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                Button {
                                    Task { await saveDisplayName() }
                                } label: {
                                    HStack(spacing: 8) {
                                        if savingName {
                                            ProgressView().tint(p.accentText)
                                        }
                                        Text(savingName ? L10n.t("保存中…", "Saving…") : L10n.t("保存资料", "Save Profile"))
                                            .font(.system(size: 15, weight: .semibold))
                                            .foregroundStyle(canSave ? p.accentText : p.textMuted)
                                    }
                                    .frame(maxWidth: .infinity)
                                    .frame(height: 46)
                                    .background(canSave ? p.accent : p.border)
                                    .clipShape(Capsule())
                                }
                                .buttonStyle(.plain)
                                .disabled(!canSave)
                            }
                            .padding(14)
                        }
                    }

                    // Security / Change Password & Devices
                    VStack(alignment: .leading, spacing: 8) {
                        Text(L10n.t("安全与设备", "Security & Devices"))
                            .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
                            .foregroundStyle(p.textSecondary)
                            .padding(.leading, 6)

                        RokBotCardGroup {
                            Button {
                                RokBotHaptics.lightClick()
                                showChangePassword = true
                            } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: "key")
                                        .font(.system(size: 16))
                                        .foregroundStyle(p.textPrimary)
                                        .frame(width: 24)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(L10n.t("修改密码", "Change Password"))
                                            .font(.system(size: RokBotType.navRowSize))
                                            .foregroundStyle(p.textPrimary)
                                        Text(L10n.t("修改当前账号的 Host 登录密码", "Update your Host account password"))
                                            .font(.system(size: 13))
                                            .foregroundStyle(p.textSecondary)
                                    }
                                    Spacer()
                                    ChevronGlyph()
                                }
                                .padding(.horizontal, 16)
                                .padding(.vertical, 12)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)

                            if let onOpenConnection {
                                RokBotDivider()

                                Button {
                                    RokBotHaptics.lightClick()
                                    onOpenConnection()
                                } label: {
                                    HStack(spacing: 12) {
                                        Image(systemName: "iphone")
                                            .font(.system(size: 16))
                                            .foregroundStyle(p.textPrimary)
                                            .frame(width: 24)
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(L10n.t("已登录设备", "Signed-in Devices"))
                                                .font(.system(size: RokBotType.navRowSize))
                                                .foregroundStyle(p.textPrimary)
                                            Text(L10n.t("查看并管理当前账号下的设备会话", "Inspect and manage signed-in devices"))
                                                .font(.system(size: 13))
                                                .foregroundStyle(p.textSecondary)
                                        }
                                        Spacer()
                                        ChevronGlyph()
                                    }
                                    .padding(.horizontal, 16)
                                    .padding(.vertical, 12)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                            }
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 32)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .background(p.bgPaper.ignoresSafeArea())
        .navigationBarBackButtonHidden(true)
        .enableInteractivePopGesture()
        .onAppear { populateInitial() }
        .task { await refreshProfile() }
        .photosPicker(isPresented: $showPhotoPicker, selection: $pickerItem, matching: .images)
        .onChange(of: pickerItem) { _, newItem in
            guard let newItem else { return }
            Task { await handlePickedPhoto(newItem) }
        }
        .sheet(isPresented: $showPhotoSheet, onDismiss: {
            guard let action = pendingPhotoAction else { return }
            pendingPhotoAction = nil
            switch action {
            case .camera:
                showCameraPicker = true
            case .photoLibrary:
                showPhotoPicker = true
            }
        }) {
            changePhotoSheet(palette: p)
                .presentationDetents([.height(hasAvatar ? 310 : 255)])
                .presentationCornerRadius(RokBotRadius.sheet)
        }
        .sheet(isPresented: $showCameraPicker) {
            CameraCapturePicker(
                onPicked: { img in
                    showCameraPicker = false
                    pendingCropImage = img
                    showAdjustPhotoSheet = true
                },
                onCancel: { showCameraPicker = false }
            )
            .ignoresSafeArea()
        }
        .sheet(isPresented: $showAdjustPhotoSheet) {
            AdjustPhotoSheet(
                title: L10n.t("调整头像", "Adjust Photo"),
                initialImage: pendingCropImage,
                onConfirm: { pngBase64, _ in
                    pendingCropImage = nil
                    showAdjustPhotoSheet = false
                    Task { await uploadAvatar(pngBase64: pngBase64) }
                },
                onCancel: {
                    pendingCropImage = nil
                    showAdjustPhotoSheet = false
                }
            )
        }
        .sheet(isPresented: $showChangePassword) {
            ChangePasswordSheet(session: session)
        }
    }

    private func changePhotoSheet(palette p: RokBotPalette) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            Text(L10n.t("更换头像", "Change profile photo"))
                .font(.system(size: 18, weight: .bold))
                .foregroundStyle(p.textPrimary)
                .padding(.top, 8)

            RokBotCardGroup {
                Button {
                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        pendingPhotoAction = .camera
                        showPhotoSheet = false
                    } else {
                        pendingPhotoAction = nil
                        showPhotoSheet = false
                        RokBotHaptics.reject()
                        errorMessage = L10n.t("此设备没有可用相机，请从相册选择照片。", "No camera available on this device. Choose from Photos instead.")
                        session.showToast(L10n.t("此设备没有可用相机", "No camera available on this device"))
                    }
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "camera")
                            .font(.system(size: 16))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 24)
                        Text(L10n.t("拍照", "Take photo"))
                            .font(.system(size: RokBotType.navRowSize))
                            .foregroundStyle(p.textPrimary)
                        Spacer()
                        ChevronGlyph()
                    }
                    .padding(.horizontal, 16)
                    .frame(minHeight: RokBotSize.rowMin)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                RokBotDivider()

                Button {
                    pendingPhotoAction = .photoLibrary
                    showPhotoSheet = false
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "photo")
                            .font(.system(size: 16))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 24)
                        Text(L10n.t("从相册选择", "Choose from Photos"))
                            .font(.system(size: RokBotType.navRowSize))
                            .foregroundStyle(p.textPrimary)
                        Spacer()
                        ChevronGlyph()
                    }
                    .padding(.horizontal, 16)
                    .frame(minHeight: RokBotSize.rowMin)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if hasAvatar {
                    RokBotDivider()
                    Button {
                        pendingPhotoAction = nil
                        showPhotoSheet = false
                        Task { await removeAvatar() }
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "trash")
                                .font(.system(size: 16))
                                .foregroundStyle(p.danger)
                                .frame(width: 24)
                            Text(L10n.t("移除头像", "Remove photo"))
                                .font(.system(size: RokBotType.navRowSize))
                                .foregroundStyle(p.danger)
                            Spacer()
                        }
                        .padding(.horizontal, 16)
                        .frame(minHeight: RokBotSize.rowMin)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }

            Button {
                pendingPhotoAction = nil
                showPhotoSheet = false
            } label: {
                Text(L10n.t("取消", "Cancel"))
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(p.textPrimary)
                    .frame(maxWidth: .infinity)
                    .frame(height: 46)
                    .background(p.bgCard)
                    .clipShape(Capsule())
                    .overlay(Capsule().stroke(p.border, lineWidth: 1))
            }
            .buttonStyle(.plain)

            Spacer()
        }
        .padding(.horizontal, 16)
        .padding(.top, 8)
        .background(p.bgPaper.ignoresSafeArea())
    }

    private func populateInitial() {
        displayName = initialProfile?.displayName.isEmpty == false ? (initialProfile?.displayName ?? "") : vm.profileName
        avatarDataUrl = initialProfile?.avatarDataUrl ?? vm.profileAvatarDataUrl ?? session.profileAvatarDataUrl
        username = initialProfile?.username ?? session.hostProfile?.user?.username ?? ""
        role = initialProfile?.role ?? session.hostProfile?.user?.role ?? ""
        hostName = initialProfile?.hostName ?? session.hostProfile?.gatewayUrl ?? ""
    }

    private func refreshProfile() async {
        if let fresh = try? await session.http.fetchProfile() {
            if !fresh.displayName.isEmpty { displayName = fresh.displayName }
            avatarDataUrl = fresh.avatarDataUrl
            if let u = fresh.username, !u.isEmpty { username = u }
            if let r = fresh.role, !r.isEmpty { role = r }
            if let h = fresh.hostName, !h.isEmpty { hostName = h }
            onProfileUpdated(fresh)
        }
    }

    private func handlePickedPhoto(_ item: PhotosPickerItem) async {
        defer { pickerItem = nil }
        errorMessage = nil
        let result = await PickedMediaTransferable.loadBoundedAvatarImage(from: item)
        if let img = result.image {
            pendingCropImage = img
            showAdjustPhotoSheet = true
        } else if let msg = result.errorMessage {
            RokBotHaptics.reject()
            errorMessage = msg
            session.showToast(msg)
        }
    }

    private func uploadAvatar(pngBase64: String) async {
        uploadingAvatar = true
        errorMessage = nil
        defer { uploadingAvatar = false }
        let dataUrl = "data:image/png;base64,\(pngBase64)"
        do {
            let trimmedName = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
            try await vm.updateProfile(
                displayName: trimmedName.isEmpty ? nil : trimmedName,
                avatarDataUrl: dataUrl,
                includeAvatarNull: false
            )
            avatarDataUrl = dataUrl
            let updated = ProfileResponse(
                displayName: vm.profileName,
                avatarDataUrl: vm.profileAvatarDataUrl,
                username: username,
                role: role,
                hostName: hostName
            )
            onProfileUpdated(updated)
            RokBotHaptics.confirm()
            session.showToast(L10n.t("头像已更新", "Profile photo updated"))
        } catch {
            RokBotHaptics.reject()
            errorMessage = L10n.t("上传头像失败：\(error.localizedDescription)", "Failed to upload photo: \(error.localizedDescription)")
        }
    }

    private func removeAvatar() async {
        uploadingAvatar = true
        errorMessage = nil
        defer { uploadingAvatar = false }
        do {
            try await vm.deleteProfileAvatar()
            avatarDataUrl = nil
            let updated = ProfileResponse(
                displayName: vm.profileName,
                avatarDataUrl: nil,
                username: username,
                role: role,
                hostName: hostName
            )
            onProfileUpdated(updated)
            RokBotHaptics.confirm()
            session.showToast(L10n.t("已移除头像", "Profile photo removed"))
        } catch {
            RokBotHaptics.reject()
            errorMessage = L10n.t("移除头像失败：\(error.localizedDescription)", "Failed to remove photo: \(error.localizedDescription)")
        }
    }

    private func saveDisplayName() async {
        let trimmed = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        savingName = true
        errorMessage = nil
        defer { savingName = false }
        do {
            try await vm.updateProfile(displayName: trimmed, avatarDataUrl: avatarDataUrl, includeAvatarNull: false)
            let updated = ProfileResponse(
                displayName: vm.profileName,
                avatarDataUrl: vm.profileAvatarDataUrl,
                username: username,
                role: role,
                hostName: hostName
            )
            onProfileUpdated(updated)
            RokBotHaptics.confirm()
            session.showToast(L10n.t("资料已保存", "Profile saved"))
        } catch {
            RokBotHaptics.reject()
            errorMessage = L10n.t("保存失败：\(error.localizedDescription)", "Save failed: \(error.localizedDescription)")
        }
    }
}

struct ChangePasswordSheet: View {
    let session: AppSessionViewModel
    var onSuccess: (() -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var currentPassword = ""
    @State private var newPassword = ""
    @State private var confirmPassword = ""
    @State private var revokeOtherDevices = false
    @State private var showCurrent = false
    @State private var showNew = false
    @State private var showConfirm = false
    @State private var submitting = false
    @State private var errorText: String? = nil

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    passwordField(
                        label: L10n.t("当前密码", "Current Password"),
                        text: $currentPassword,
                        revealed: $showCurrent,
                        palette: p
                    )
                    passwordField(
                        label: L10n.t("新密码（至少 8 位）", "New Password (min 8 chars)"),
                        text: Binding(
                            get: { newPassword },
                            set: { newPassword = String($0.prefix(128)); errorText = nil }
                        ),
                        revealed: $showNew,
                        palette: p
                    )
                    passwordField(
                        label: L10n.t("确认新密码", "Confirm New Password"),
                        text: Binding(
                            get: { confirmPassword },
                            set: { confirmPassword = String($0.prefix(128)); errorText = nil }
                        ),
                        revealed: $showConfirm,
                        palette: p
                    )

                    RokBotCardGroup {
                        HStack(spacing: 12) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(L10n.t("同时下线其他设备", "Sign out other devices"))
                                    .font(.system(size: 15, weight: .medium))
                                    .foregroundStyle(p.textPrimary)
                                Text(L10n.t("撤销其他已配对设备的会话令牌", "Revoke sessions on all other devices"))
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(p.textMuted)
                            }
                            Spacer()
                            Toggle("", isOn: $revokeOtherDevices)
                                .labelsHidden()
                                .toggleStyle(RokBotMonochromeToggleStyle())
                                .disabled(submitting)
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)
                    }

                    if let errorText {
                        Text(errorText)
                            .font(.system(size: 13))
                            .foregroundStyle(p.danger)
                            .padding(.horizontal, 4)
                    }

                    Button {
                        Task { await submit() }
                    } label: {
                        HStack(spacing: 8) {
                            if submitting {
                                ProgressView().tint(p.accentText)
                            }
                            Text(submitting ? L10n.t("提交中…", "Saving…") : L10n.t("确认修改", "Update"))
                                .font(.system(size: 15.5, weight: .semibold))
                                .foregroundStyle(p.accentText)
                        }
                        .frame(maxWidth: .infinity)
                        .frame(height: 48)
                        .background(p.accent)
                        .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(submitting)
                    .padding(.top, 4)
                }
                .padding(16)
            }
            .scrollDismissesKeyboard(.interactively)
            .background(p.bgSidebar.ignoresSafeArea())
            .navigationTitle(L10n.t("修改密码", "Change Password"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("取消", "Cancel")) { dismiss() }
                        .disabled(submitting)
                }
            }
        }
    }

    private func passwordField(
        label: String,
        text: Binding<String>,
        revealed: Binding<Bool>,
        palette p: RokBotPalette
    ) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Text(label)
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(p.textSecondary)
                .padding(.leading, 4)
            HStack(spacing: 8) {
                Image(systemName: "lock")
                    .font(.system(size: 14))
                    .foregroundStyle(p.textMuted)
                Group {
                    if revealed.wrappedValue {
                        TextField("••••••••", text: text)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                    } else {
                        SecureField("••••••••", text: text)
                    }
                }
                .font(.system(size: 15))
                .foregroundStyle(p.textPrimary)
                .disabled(submitting)

                Button {
                    revealed.wrappedValue.toggle()
                } label: {
                    Image(systemName: revealed.wrappedValue ? "eye.slash" : "eye")
                        .font(.system(size: 14))
                        .foregroundStyle(p.textMuted)
                        .frame(width: 32, height: 32)
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 14)
            .frame(height: 46)
            .background(p.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.input, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: RokBotRadius.input, style: .continuous).stroke(p.border, lineWidth: 1))
        }
    }

    private func submit() async {
        guard !submitting else { return }
        if currentPassword.isEmpty {
            errorText = L10n.t("请输入当前密码", "Please enter your current password")
            RokBotHaptics.reject()
            return
        }
        if newPassword.count < 8 {
            errorText = L10n.t("新密码至少需要 8 位字符", "New password must be at least 8 characters")
            RokBotHaptics.reject()
            return
        }
        if newPassword.count > 128 {
            errorText = L10n.t("新密码不能超过 128 位字符", "New password must be at most 128 characters")
            RokBotHaptics.reject()
            return
        }
        if newPassword != confirmPassword {
            errorText = L10n.t("两次输入的新密码不一致", "New passwords do not match")
            RokBotHaptics.reject()
            return
        }
        if newPassword == currentPassword {
            errorText = L10n.t("新密码不能与当前密码相同", "New password must be different from current password")
            RokBotHaptics.reject()
            return
        }

        submitting = true
        errorText = nil
        defer { submitting = false }

        do {
            let res = try await session.http.changePassword(
                currentPassword: currentPassword,
                newPassword: newPassword,
                revokeOtherDevices: revokeOtherDevices
            )
            RokBotHaptics.confirm()
            if revokeOtherDevices && res.revokedDevicesCount > 0 {
                session.showToast(L10n.t(
                    "密码已修改，已下线 \(res.revokedDevicesCount) 台其他设备",
                    "Password updated (\(res.revokedDevicesCount) other device(s) signed out)"
                ))
            } else {
                session.showToast(L10n.t("密码已修改", "Password updated"))
            }
            onSuccess?()
            dismiss()
        } catch {
            RokBotHaptics.reject()
            if let rokErr = error as? RokBotError, let code = rokErr.statusCode {
                switch code {
                case 401:
                    errorText = L10n.t("当前密码不正确", "Current password is incorrect")
                case 429:
                    errorText = L10n.t("尝试过于频繁，请稍后再试", "Too many attempts. Please try again later.")
                default:
                    errorText = error.localizedDescription
                }
            } else {
                errorText = error.localizedDescription
            }
        }
    }
}

// MARK: - Appearance (with Bot Color in Chat), Language (with zh-TW), Haptics, Timezone, Task Progress Board

private struct AppearanceSettingsView: View {
    @Bindable var session: AppSessionViewModel
    var onOpenAvatarStyle: () -> Void = {}
    var onOpenLanguage: () -> Void = {}
    var onOpenHaptics: () -> Void = {}
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                Text(L10n.t("主题模式", "Theme"))
                    .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
                    .foregroundStyle(p.textSecondary)
                    .padding(.leading, 6)

                // 3 Visual Light / Dark / System Mini-Chat Preview Cards
                HStack(spacing: 10) {
                    ForEach(AppAppearance.allCases) { item in
                        appearancePreviewCard(item, selected: session.appearance == item, palette: p)
                    }
                }

                Text(L10n.t("聊天个性化", "Chat Personalization"))
                    .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
                    .foregroundStyle(p.textSecondary)
                    .padding(.leading, 6)

                RokBotCardGroup {
                    HStack(spacing: 12) {
                        Image(systemName: "paintpalette")
                            .font(.system(size: 16))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 24)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(L10n.t("聊天中使用 Bot 主题色", "Bot Color in Chat"))
                                .font(.system(size: RokBotType.navRowSize))
                                .foregroundStyle(p.textPrimary)
                            Text(L10n.t("使用每个 Bot 的主题色柔和点缀聊天界面", "Tint chat accents subtly with each Bot's color"))
                                .font(.system(size: 13))
                                .foregroundStyle(p.textSecondary)
                        }
                        Spacer()
                        Toggle("", isOn: Binding(
                            get: { session.botColorInChat },
                            set: { enabled in session.setBotColorInChat(enabled) }
                        ))
                        .labelsHidden()
                        .toggleStyle(RokBotMonochromeToggleStyle())
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)

                    RokBotDivider()

                    // Live Bot Color Preview
                    liveBotColorPreview(enabled: session.botColorInChat, palette: p)
                }

                Text(L10n.t("图标、语言与触感", "Icon, Language & Haptics"))
                    .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
                    .foregroundStyle(p.textSecondary)
                    .padding(.leading, 6)

                RokBotCardGroup {
                    Button {
                        RokBotHaptics.lightClick()
                        onOpenAvatarStyle()
                    } label: {
                        HStack(spacing: 12) {
                            RokBotLivingAvatar(
                                style: session.globalAvatarStyle,
                                seed: "settings-preview",
                                name: "RokBot",
                                size: 26,
                                isActive: false
                            )
                            Text(L10n.t("Bot 图标样式", "Bot Icon Style"))
                                .font(.system(size: RokBotType.navRowSize))
                                .foregroundStyle(p.textPrimary)
                            Spacer()
                            Text(L10n.t(session.globalAvatarStyle.nameZh, session.globalAvatarStyle.nameEn))
                                .font(.system(size: 14))
                                .foregroundStyle(p.textSecondary)
                            ChevronGlyph()
                        }
                        .padding(.horizontal, 16)
                        .frame(minHeight: RokBotSize.rowMin)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    RokBotDivider()

                    Button {
                        RokBotHaptics.lightClick()
                        onOpenLanguage()
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "globe.badge.chevron.backward")
                                .font(.system(size: 16))
                                .foregroundStyle(p.textPrimary)
                                .frame(width: 24)
                            Text(L10n.t("语言", "Language"))
                                .font(.system(size: RokBotType.navRowSize))
                                .foregroundStyle(p.textPrimary)
                            Spacer()
                            Text(friendlyLanguageLabel(effectiveLanguageKey(for: session.language)))
                                .font(.system(size: 14))
                                .foregroundStyle(p.textSecondary)
                            ChevronGlyph()
                        }
                        .padding(.horizontal, 16)
                        .frame(minHeight: RokBotSize.rowMin)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    RokBotDivider()

                    Button {
                        RokBotHaptics.lightClick()
                        onOpenHaptics()
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "iphone.radiowaves.left.and.right")
                                .font(.system(size: 16))
                                .foregroundStyle(p.textPrimary)
                                .frame(width: 24)
                            Text(L10n.t("触感反馈", "Haptics"))
                                .font(.system(size: RokBotType.navRowSize))
                                .foregroundStyle(p.textPrimary)
                            Spacer()
                            Text(session.hapticsEnabled ? L10n.t("开", "On") : L10n.t("关", "Off"))
                                .font(.system(size: 14))
                                .foregroundStyle(p.textSecondary)
                            ChevronGlyph()
                        }
                        .padding(.horizontal, 16)
                        .frame(minHeight: RokBotSize.rowMin)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(16)
        }
        .background(p.bgPaper.ignoresSafeArea())
        .navigationTitle(L10n.t("外观与交互", "Appearance & Interaction"))
        .navigationBarTitleDisplayMode(.inline)
    }

    private func appearancePreviewCard(_ item: AppAppearance, selected: Bool, palette p: RokBotPalette) -> some View {
        Button {
            RokBotHaptics.tick()
            withAnimation(.easeInOut(duration: 0.2)) {
                session.setAppearance(item)
            }
        } label: {
            VStack(spacing: 8) {
                ZStack {
                    switch item {
                    case .light:
                        miniChatPreviewCanvas(dark: false)
                    case .dark:
                        miniChatPreviewCanvas(dark: true)
                    case .system:
                        GeometryReader { geo in
                            HStack(spacing: 0) {
                                miniChatPreviewCanvas(dark: false)
                                    .frame(width: geo.size.width / 2)
                                    .clipped()
                                miniChatPreviewCanvas(dark: true)
                                    .frame(width: geo.size.width / 2)
                                    .clipped()
                            }
                        }
                    }
                }
                .frame(height: 108)
                .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
                .overlay(
                    RoundedRectangle(cornerRadius: 14, style: .continuous)
                        .stroke(selected ? p.accent : p.border, lineWidth: selected ? 2.2 : 1)
                )

                HStack(spacing: 4) {
                    Text(item.displayName)
                        .font(.system(size: 13, weight: selected ? .semibold : .medium))
                        .foregroundStyle(selected ? p.textPrimary : p.textSecondary)
                    if selected {
                        Image(systemName: "checkmark.circle.fill")
                            .font(.system(size: 13))
                            .foregroundStyle(p.accent)
                    }
                }
            }
            .frame(maxWidth: .infinity)
            .contentShape(Rectangle())
        }
        .buttonStyle(RokBotRowPressStyle())
    }

    private func miniChatPreviewCanvas(dark: Bool) -> some View {
        let bg = dark ? Color(rokHex: "#141414") : Color(rokHex: "#FCFCFC")
        let botBubble = dark ? Color(rokHex: "#242426") : Color(rokHex: "#F1F1F3")
        let userBubble = dark ? Color(rokHex: "#F3F3F5") : Color(rokHex: "#18181B")
        let lineCol = dark ? Color.white.opacity(0.35) : Color.black.opacity(0.28)
        let userLineCol = dark ? Color.black.opacity(0.45) : Color.white.opacity(0.65)

        return ZStack {
            bg
            VStack(alignment: .leading, spacing: 7) {
                HStack(spacing: 5) {
                    Circle().fill(Color(rokHex: "#1084FE")).frame(width: 10, height: 10)
                    RoundedRectangle(cornerRadius: 3).fill(lineCol).frame(width: 34, height: 5)
                    Spacer()
                }
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(botBubble)
                    .frame(width: 66, height: 22)
                    .overlay(
                        VStack(alignment: .leading, spacing: 3) {
                            RoundedRectangle(cornerRadius: 2).fill(lineCol).frame(width: 44, height: 3.5)
                            RoundedRectangle(cornerRadius: 2).fill(lineCol).frame(width: 28, height: 3.5)
                        }
                        .padding(.horizontal, 6),
                        alignment: .leading
                    )
                HStack {
                    Spacer()
                    RoundedRectangle(cornerRadius: 7, style: .continuous)
                        .fill(userBubble)
                        .frame(width: 52, height: 18)
                        .overlay(
                            RoundedRectangle(cornerRadius: 2).fill(userLineCol).frame(width: 34, height: 3.5)
                        )
                }
                Spacer()
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(botBubble)
                    .frame(height: 16)
            }
            .padding(8)
        }
    }

    private func liveBotColorPreview(enabled: Bool, palette p: RokBotPalette) -> some View {
        let hue = BotHueTokens.forHue("purple", isDark: scheme == .dark)
        let userBg = enabled ? hue.strong : p.accent
        let userText = enabled ? hue.onSolid : p.accentText
        let badgeBg = enabled ? hue.pale : p.bgSurface2
        let badgeFg = enabled ? hue.strong : p.textSecondary

        return VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Text(L10n.t("实时预览", "Live Preview"))
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(p.textSecondary)
                Spacer()
                Text(enabled ? L10n.t("已启用 Bot 主题色", "Bot Tint Active") : L10n.t("经典单色", "Monochrome"))
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(badgeFg)
                    .padding(.horizontal, 8)
                    .padding(.vertical, 3)
                    .background(badgeBg)
                    .clipShape(Capsule())
            }

            VStack(spacing: 8) {
                HStack {
                    Text(L10n.t("需要我帮你整理今天的重点吗？", "Want me to summarize today's highlights?"))
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.textPrimary)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 7)
                        .background(p.bgSurface2)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    Spacer()
                }
                HStack {
                    Spacer()
                    Text(L10n.t("好的，列出 3 条最关键的。", "Yes, list the top 3 takeaways."))
                        .font(.system(size: 12.5, weight: .medium))
                        .foregroundStyle(userText)
                        .padding(.horizontal, 11)
                        .padding(.vertical, 7)
                        .background(userBg)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                }
            }
            .padding(10)
            .background(p.bgPaper)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.borderSubtle, lineWidth: 1))
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .animation(.easeInOut(duration: 0.22), value: enabled)
    }
}

private struct LanguageSettingsView: View {
    @Bindable var session: AppSessionViewModel
    @Environment(\.colorScheme) private var scheme
    @State private var searchText: String = ""

    private var filteredLanguages: [AppLanguage] {
        let q = searchText.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if q.isEmpty { return AppLanguage.supportedLanguages }
        return AppLanguage.supportedLanguages.filter {
            $0.rawValue.lowercased().contains(q)
                || $0.nativeName.lowercased().contains(q)
                || $0.englishName.lowercased().contains(q)
        }
    }

    var body: some View {
        let selectedKey = effectiveLanguageKey(for: session.language)
        let p = RokBotPalette.forScheme(scheme)
        ScrollView {
            VStack(spacing: 12) {
                HStack(spacing: 8) {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(p.textMuted)
                    TextField(L10n.t("搜索语言…", "Search languages..."), text: $searchText)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                .padding(.horizontal, 12)
                .frame(height: 40)
                .background(p.bgCard, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
                .padding(.horizontal, 16)

                RokBotCardGroup {
                    if searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                        languageRow(
                            key: "system",
                            selectedKey: selectedKey,
                            title: L10n.t("跟随系统", "System"),
                            subtitle: nil,
                            palette: p
                        ) {
                            UserDefaults.standard.set("", forKey: languageVariantDefaultsKey)
                            session.setLanguage(.system)
                        }
                    }
                    ForEach(Array(filteredLanguages.enumerated()), id: \.element.rawValue) { idx, lang in
                        if idx > 0 || searchText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            RokBotDivider()
                        }
                        languageRow(
                            key: lang.rawValue,
                            selectedKey: selectedKey,
                            title: lang.nativeName,
                            subtitle: lang.nativeName == lang.englishName ? nil : lang.englishName,
                            palette: p
                        ) {
                            UserDefaults.standard.set(lang == .zhTW ? "zh-TW" : "", forKey: languageVariantDefaultsKey)
                            session.setLanguage(lang)
                        }
                    }
                }
                .padding(.horizontal, 16)
            }
            .padding(.vertical, 16)
        }
        .background(p.bgPaper.ignoresSafeArea())
        .navigationTitle(L10n.t("语言", "Language"))
        .navigationBarTitleDisplayMode(.inline)
    }

    private func languageRow(
        key: String,
        selectedKey: String,
        title: String,
        subtitle: String?,
        palette p: RokBotPalette,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            RokBotHaptics.tick()
            action()
        } label: {
            HStack {
                VStack(alignment: .leading, spacing: 2) {
                    Text(title)
                        .font(.system(size: RokBotType.navRowSize))
                        .foregroundStyle(p.textPrimary)
                    if let subtitle {
                        Text(subtitle)
                            .font(.system(size: 12))
                            .foregroundStyle(p.textMuted)
                    }
                }
                Spacer()
                if selectedKey == key {
                    Image(systemName: "checkmark")
                        .font(.system(size: 15, weight: .semibold))
                        .foregroundStyle(p.accent)
                }
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 56)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

private struct HapticsSettingsView: View {
    @Bindable var session: AppSessionViewModel
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        ScrollView {
            RokBotCardGroup {
                HStack(spacing: 12) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(L10n.t("启用触感反馈", "Enable haptic feedback"))
                            .font(.system(size: RokBotType.navRowSize))
                            .foregroundStyle(p.textPrimary)
                        Text(L10n.t("长按消息、开关切换与滑动引用时触发震动反馈", "Vibrate on long-press, switches, and swipe-to-quote"))
                            .font(.system(size: 13))
                            .foregroundStyle(p.textSecondary)
                    }
                    Spacer()
                    Toggle("", isOn: Binding(
                        get: { session.hapticsEnabled },
                        set: { enabled in
                            session.setHapticsEnabled(enabled)
                            if enabled { RokBotHaptics.heavyClick() }
                        }
                    ))
                    .labelsHidden()
                    .toggleStyle(RokBotMonochromeToggleStyle())
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 12)

                RokBotDivider()

                Button {
                    if session.hapticsEnabled { RokBotHaptics.heavyClick() }
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "iphone.radiowaves.left.and.right")
                            .font(.system(size: 16))
                            .foregroundStyle(session.hapticsEnabled ? p.textPrimary : p.textMuted)
                            .frame(width: 24)
                        Text(L10n.t("测试长按触感", "Test long-press pulse"))
                            .font(.system(size: RokBotType.navRowSize))
                            .foregroundStyle(session.hapticsEnabled ? p.textPrimary : p.textMuted)
                        Spacer()
                    }
                    .padding(.horizontal, 16)
                    .frame(minHeight: RokBotSize.rowMin)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!session.hapticsEnabled)

                RokBotDivider()

                Button {
                    if session.hapticsEnabled { RokBotHaptics.tick() }
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "hand.tap")
                            .font(.system(size: 16))
                            .foregroundStyle(session.hapticsEnabled ? p.textPrimary : p.textMuted)
                            .frame(width: 24)
                        Text(L10n.t("测试滑动阈值触感", "Test quote threshold tick"))
                            .font(.system(size: RokBotType.navRowSize))
                            .foregroundStyle(session.hapticsEnabled ? p.textPrimary : p.textMuted)
                        Spacer()
                    }
                    .padding(.horizontal, 16)
                    .frame(minHeight: RokBotSize.rowMin)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!session.hapticsEnabled)
            }
            .padding(16)
        }
        .background(p.bgPaper.ignoresSafeArea())
        .navigationTitle(L10n.t("触感反馈", "Haptics"))
        .navigationBarTitleDisplayMode(.inline)
    }
}

private struct TimezoneSettingsView: View {
    let session: AppSessionViewModel
    @Binding var autoTimeZone: Bool
    let onChanged: () async -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @State private var search = ""
    @State private var saving = false
    @State private var errorMessage: String? = nil

    private var currentZone: String {
        session.home.settings.userTimeZone ?? TimeZone.current.identifier
    }

    private var filteredZones: [String] {
        let all = TimeZone.knownTimeZoneIdentifiers.sorted()
        let q = search.trimmingCharacters(in: .whitespacesAndNewlines)
        if q.isEmpty {
            return [currentZone] + all.filter { $0 != currentZone }
        }
        return all.filter { $0.localizedCaseInsensitiveContains(q) }
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        List {
            if let errorMessage {
                Text(errorMessage).foregroundStyle(p.danger).font(.caption)
            }
            Section {
                Toggle(isOn: Binding(
                    get: { autoTimeZone },
                    set: { next in Task { await mutateAutoTimeZone(next) } }
                )) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(L10n.t("自动设置时区", "Set time zone automatically"))
                            .foregroundStyle(p.textPrimary)
                        Text(L10n.t("Bot 的电脑跟随本设备时区", "Your Bot's computer follows this device's time zone"))
                            .font(.caption)
                            .foregroundStyle(p.textSecondary)
                    }
                }
                .toggleStyle(RokBotMonochromeToggleStyle())
                .disabled(saving)
            }
            Section(L10n.t("手动选择时区", "Manual Time Zone")) {
                ForEach(filteredZones, id: \.self) { zone in
                    Button {
                        guard !saving, !autoTimeZone else { return }
                        saving = true
                        errorMessage = nil
                        Task {
                            defer { saving = false }
                            do {
                                let updated = try await session.http.setHostSettings([
                                    "userTimeZoneOverride": .bool(true),
                                    "userTimeZone": .string(zone),
                                ])
                                session.home.updateSettings(updated)
                                RokBotHaptics.confirm()
                                session.showToast(L10n.t("已设置时区：\(zone)", "Time zone set to \(zone)"))
                                await onChanged()
                                dismiss()
                            } catch {
                                RokBotHaptics.reject()
                                errorMessage = error.localizedDescription
                            }
                        }
                    } label: {
                        HStack {
                            Text(zone).foregroundStyle(p.textPrimary)
                            Spacer()
                            if currentZone == zone {
                                Image(systemName: "checkmark").foregroundStyle(p.accent)
                            }
                        }
                    }
                    .disabled(saving || autoTimeZone)
                }
            }
            .opacity(autoTimeZone ? 0.45 : 1.0)
        }
        .searchable(text: $search, prompt: L10n.t("搜索 IANA 时区…", "Search IANA time zone…"))
        .navigationTitle(L10n.t("时区", "Time zone"))
        .navigationBarTitleDisplayMode(.inline)
    }

    private func mutateAutoTimeZone(_ auto: Bool) async {
        let prev = autoTimeZone
        autoTimeZone = auto
        saving = true
        errorMessage = nil
        defer { saving = false }
        let tz = TimeZone.current.identifier
        do {
            let updated = try await session.http.setHostSettings([
                "userTimeZoneOverride": .bool(!auto),
                "userTimeZone": .string(tz),
            ])
            session.home.updateSettings(updated)
            autoTimeZone = !updated.userTimeZoneOverride
            RokBotHaptics.confirm()
            await onChanged()
        } catch {
            autoTimeZone = prev
            RokBotHaptics.reject()
            errorMessage = error.localizedDescription
        }
    }
}

private struct TaskProgressBoardView: View {
    @Bindable var session: AppSessionViewModel
    @Environment(\.colorScheme) private var scheme

    private var activeAgents: [AgentSummary] {
        session.home.agents.filter { $0.activeProgress != nil || $0.isRunning }
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if activeAgents.isEmpty {
                    ContentUnavailableView(
                        L10n.t("暂无进行中的任务", "No active tasks"),
                        systemImage: "checklist",
                        description: Text(L10n.t("所有 Bot 当前均处于空闲状态。", "All Bots are currently idle."))
                    )
                    .padding(.top, 48)
                } else {
                    ForEach(activeAgents) { agent in
                        RokBotCardGroup {
                            Button {
                                session.openAgent(agent.id)
                            } label: {
                                VStack(alignment: .leading, spacing: 8) {
                                    HStack(spacing: 10) {
                                        AgentAvatarView(
                                            agent: agent,
                                            size: 36,
                                            showRunningDot: agent.isRunning,
                                            globalStyle: session.globalAvatarStyle,
                                            http: session.http
                                        )
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(agent.name)
                                                .font(.system(size: 16, weight: .semibold))
                                                .foregroundStyle(p.textPrimary)
                                            Text(agent.activeProgress?.cardTitle ?? L10n.t("运行中", "Running"))
                                                .font(.system(size: 13))
                                                .foregroundStyle(p.textSecondary)
                                        }
                                        Spacer()
                                        ChevronGlyph()
                                    }
                                    if let summary = agent.activeProgress?.summary, !summary.isEmpty {
                                        Text(summary)
                                            .font(.system(size: 13))
                                            .foregroundStyle(p.textSecondary)
                                    }
                                }
                                .padding(14)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
            }
            .padding(16)
        }
        .background(p.bgPaper.ignoresSafeArea())
        .navigationTitle(L10n.t("任务进度看板", "Task Progress Board"))
        .navigationBarTitleDisplayMode(.inline)
    }
}

// MARK: - Notification Sounds (Play Notification Sound master toggle + Friendly Labels)

private struct NotificationSoundsView: View {
    let session: AppSessionViewModel
    @Binding var notificationsEnabled: Bool
    @Binding var notificationFrequency: String
    @Binding var selectedSound: String
    @Binding var playSound: Bool

    @Environment(\.colorScheme) private var scheme
    @State private var player: AVAudioPlayer?
    @State private var playingSoundKey: String? = nil
    @State private var playIndicatorTask: Task<Void, Never>? = nil
    @State private var previewAudioSessionActive = false
    @State private var saving = false
    @State private var savingNotif = false
    @State private var savingFreq = false
    @State private var isSendingTestPush = false
    @State private var testPushStatus: (ok: Bool, message: String)? = nil
    @State private var errorMessage: String? = nil
    @State private var showCustomSoundImporter = false

    private let soundKeys = NotificationSoundCatalog.builtinIds

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let errorMessage {
                    Text(errorMessage)
                        .font(.system(size: 13))
                        .foregroundStyle(p.danger)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(p.danger.opacity(0.1))
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                }

                // System notification permission status & action
                RokBotCardGroup {
                    let authStatus = LocalNotificationManager.shared.authorizationStatus
                    HStack(spacing: 12) {
                        Image(systemName: authStatus == .authorized || authStatus == .provisional ? "bell.badge.fill" : "bell.slash")
                            .font(.system(size: 16))
                            .foregroundStyle(authStatus == .authorized || authStatus == .provisional ? p.success : p.warning)
                            .frame(width: 24)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(L10n.t("系统通知权限", "System Notification Permission"))
                                .font(.system(size: RokBotType.navRowSize))
                                .foregroundStyle(p.textPrimary)
                            Text(
                                authStatus == .authorized || authStatus == .provisional
                                    ? L10n.t("已授权接收横幅、声音与离线推送", "Authorized for banners, sound & push alerts")
                                    : L10n.t("未开启系统通知，将无法弹出离线/后台消息提醒", "Disabled in iOS Settings; tap to enable push alerts")
                            )
                            .font(.system(size: 12.5))
                            .foregroundStyle(p.textSecondary)
                        }
                        Spacer()
                        Button(
                            authStatus == .authorized || authStatus == .provisional
                                ? L10n.t("已开启", "Enabled")
                                : (authStatus == .denied ? L10n.t("去设置", "Settings") : L10n.t("开启权限", "Enable"))
                        ) {
                            RokBotHaptics.tick()
                            if authStatus == .denied {
                                LocalNotificationManager.shared.openSystemNotificationSettings()
                            } else {
                                Task { await LocalNotificationManager.shared.requestAuthorizationIfNeeded() }
                            }
                        }
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(authStatus == .authorized || authStatus == .provisional ? p.success : p.accentText)
                        .padding(.horizontal, 10)
                        .frame(height: 28)
                        .background(authStatus == .authorized || authStatus == .provisional ? p.success.opacity(0.14) : p.accent)
                        .clipShape(Capsule())
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                }
                .task {
                    await LocalNotificationManager.shared.refreshStatus()
                }

                // Notification Preferences
                Text(L10n.t("通知设置", "Notification Preferences"))
                    .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
                    .foregroundStyle(p.textSecondary)
                    .padding(.leading, 6)

                RokBotCardGroup {
                    HStack(spacing: 12) {
                        Image(systemName: "bell")
                            .font(.system(size: 16))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 22)
                        Text(L10n.t("启用通知", "Notifications"))
                            .font(.system(size: RokBotType.navRowSize))
                            .foregroundStyle(p.textPrimary)
                        Spacer()
                        Toggle("", isOn: Binding(
                            get: { notificationsEnabled },
                            set: { next in Task { await mutateNotifications(next) } }
                        ))
                        .labelsHidden()
                        .toggleStyle(RokBotMonochromeToggleStyle())
                        .disabled(savingNotif)
                    }
                    .padding(.horizontal, 16)
                    .frame(minHeight: RokBotSize.rowMin)

                    RokBotDivider()

                    HStack(spacing: 12) {
                        Image(systemName: "line.3.horizontal.decrease")
                            .font(.system(size: 16))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 22)
                        RokBotDropdownSelect(
                            title: L10n.t("通知频率", "Frequency"),
                            selection: Binding(
                                get: { notificationFrequency },
                                set: { next in Task { await mutateNotificationFrequency(next) } }
                            ),
                            options: [
                                RokBotDropdownOption(value: "every-reply", label: L10n.t("每条回复", "Every reply")),
                                RokBotDropdownOption(value: "task-complete", label: L10n.t("仅任务完成", "Task complete only")),
                                RokBotDropdownOption(value: "attention-only", label: L10n.t("仅需处理", "Needs attention only")),
                            ]
                        )
                        .disabled(savingFreq)
                    }
                    .padding(.horizontal, 16)
                    .frame(minHeight: RokBotSize.rowMin)
                }

                // Play Notification Sound Master Toggle
                RokBotCardGroup {
                    HStack(spacing: 12) {
                        Image(systemName: playSound ? "speaker.wave.2" : "speaker.slash")
                            .font(.system(size: 16))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 24)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(L10n.t("播放通知提示音", "Play Notification Sound"))
                                .font(.system(size: RokBotType.navRowSize))
                                .foregroundStyle(p.textPrimary)
                            Text(L10n.t("关闭后新消息通知将以静音方式送达", "Deliver notifications silently when turned off"))
                                .font(.system(size: 13))
                                .foregroundStyle(p.textSecondary)
                        }
                        Spacer()
                        Toggle("", isOn: Binding(
                            get: { playSound },
                            set: { next in Task { await updatePlaySound(next) } }
                        ))
                        .labelsHidden()
                        .toggleStyle(RokBotMonochromeToggleStyle())
                        .disabled(saving)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                }

                #if canImport(ActivityKit)
                RokBotCardGroup {
                    HStack(spacing: 12) {
                        Image(systemName: "capsule.inset.filled")
                            .font(.system(size: 16))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 24)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(L10n.t("灵动岛与实时活动", "Dynamic Island & Live Activities"))
                                .font(.system(size: RokBotType.navRowSize))
                                .foregroundStyle(p.textPrimary)
                            Text(
                                LiveActivityController.shared.systemActivitiesEnabled
                                    ? L10n.t("通话、长任务进度与待审批常驻灵动岛和锁屏", "Show calls, task progress & approvals on Dynamic Island")
                                    : L10n.t("系统设置中已关闭实时活动，请前往开启", "Live Activities are disabled in iOS Settings")
                            )
                            .font(.system(size: 13))
                            .foregroundStyle(
                                LiveActivityController.shared.systemActivitiesEnabled ? p.textSecondary : p.warning
                            )
                        }
                        Spacer()
                        Toggle("", isOn: Binding(
                            get: { LiveActivityController.shared.isEnabled },
                            set: { next in LiveActivityController.shared.setEnabled(next) }
                        ))
                        .labelsHidden()
                        .toggleStyle(RokBotMonochromeToggleStyle())
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 12)
                    if !LiveActivityController.shared.systemActivitiesEnabled {
                        RokBotDivider()
                        Button {
                            if let url = URL(string: UIApplication.openSettingsURLString) {
                                UIApplication.shared.open(url)
                            }
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "gear")
                                    .font(.system(size: 13, weight: .semibold))
                                Text(L10n.t("前往系统设置开启实时活动", "Open iOS Settings for Live Activities"))
                                    .font(.system(size: 13, weight: .semibold))
                                Spacer()
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(p.textMuted)
                            }
                            .foregroundStyle(p.warning)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 10)
                        }
                        .buttonStyle(.plain)
                    }
                    #if DEBUG
                    RokBotDivider()
                    VStack(alignment: .leading, spacing: 8) {
                        Text(L10n.t("真机灵动岛预览（仅 Debug）", "Live Activity Preview (Debug)"))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(p.textSecondary)
                        HStack(spacing: 8) {
                            ForEach(
                                [
                                    ("call", L10n.t("通话", "Call")),
                                    ("task", L10n.t("任务", "Task")),
                                    ("approval", L10n.t("审批", "Approval")),
                                    ("clear", L10n.t("清除", "Clear")),
                                ],
                                id: \.0
                            ) { mode, label in
                                Button {
                                    RokBotHaptics.tick()
                                    LiveActivityController.shared.triggerDebugPreview(mode: mode)
                                } label: {
                                    Text(label)
                                        .font(.system(size: 12, weight: .semibold))
                                        .foregroundStyle(mode == "clear" ? p.textSecondary : p.textPrimary)
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 7)
                                        .background(p.bgSurface2, in: Capsule())
                                        .overlay(Capsule().stroke(p.border, lineWidth: 0.8))
                                }
                                .buttonStyle(.plain)
                            }
                        }
                        let statusText = LiveActivityController.shared.lastStatusMessage.isEmpty
                            ? L10n.t(
                                "当前活跃：\(LiveActivityController.shared.activeActivityCount) 个 · 点击后请上滑回桌面或锁屏查看",
                                "Active: \(LiveActivityController.shared.activeActivityCount) · Swipe Home or lock screen to view"
                            )
                            : LiveActivityController.shared.lastStatusMessage
                        Text(statusText)
                            .font(.system(size: 11))
                            .foregroundStyle(p.textSecondary)
                            .fixedSize(horizontal: false, vertical: true)
                    }
                    .padding(.horizontal, 16)
                    .padding(.vertical, 10)
                    #endif
                }
                .onAppear { LiveActivityController.shared.refreshState() }
                #endif

                Text(L10n.t("提示音", "Sound"))
                    .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
                    .foregroundStyle(p.textSecondary)
                    .padding(.leading, 6)

                RokBotCardGroup {
                    ForEach(Array(soundKeys.enumerated()), id: \.element) { idx, key in
                        if idx > 0 { RokBotDivider() }
                        let isSelected = selectedSound == key
                        Button {
                            guard playSound else { return }
                            RokBotHaptics.tick()
                            playBundledSound(named: key)
                            Task { await updateSound(key) }
                        } label: {
                            HStack(spacing: 12) {
                                let isPlayingThis = playingSoundKey == key
                                Image(systemName: isPlayingThis ? "waveform" : "music.note")
                                    .font(.system(size: 15))
                                    .foregroundStyle(isPlayingThis ? p.accent : (playSound ? p.textPrimary : p.textMuted))
                                    .frame(width: 22)
                                Text(friendlySoundLabel(key))
                                    .font(.system(size: RokBotType.navRowSize))
                                    .foregroundStyle(playSound ? p.textPrimary : p.textMuted)
                                Spacer()
                                if isPlayingThis {
                                    Text(L10n.t("播放中", "Playing"))
                                        .font(.system(size: 12, weight: .semibold))
                                        .foregroundStyle(p.accentText)
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 3)
                                        .background(p.accent)
                                        .clipShape(Capsule())
                                } else {
                                    Text(isSelected ? L10n.t("已选", "Selected") : L10n.t("试听", "Play"))
                                        .font(.system(size: 13))
                                        .foregroundStyle(p.textSecondary)
                                }
                                Image(systemName: isPlayingThis ? "speaker.wave.2.fill" : (isSelected ? "checkmark" : "play.fill"))
                                    .font(.system(size: 13, weight: .semibold))
                                    .foregroundStyle(isPlayingThis ? p.accent : (isSelected ? p.accent : p.textMuted))
                            }
                            .padding(.horizontal, 16)
                            .frame(minHeight: RokBotSize.rowMin)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .disabled(!playSound || saving)
                        .opacity(playSound ? 1.0 : 0.45)
                    }
                }

                // Custom notification sound (WAV / MP3 / M4A / OGG / CAF / AIFF)
                RokBotCardGroup {
                    let customName = LocalNotificationManager.shared.customSoundName
                    let isCustomSelected = selectedSound == "custom" && customName != nil
                    let isPlayingCustom = playingSoundKey == "custom"
                    VStack(spacing: 0) {
                        HStack(spacing: 12) {
                            Image(systemName: isPlayingCustom ? "waveform" : "folder.badge.music")
                                .font(.system(size: 15))
                                .foregroundStyle(isPlayingCustom ? p.accent : (playSound ? p.textPrimary : p.textMuted))
                                .frame(width: 22)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(customName.map { "\(L10n.t("自定义", "Custom")): \($0)" } ?? L10n.t("自定义提示音", "Custom sound"))
                                    .font(.system(size: RokBotType.navRowSize))
                                    .foregroundStyle(playSound ? p.textPrimary : p.textMuted)
                                    .lineLimit(1)
                                Text(L10n.t("支持 WAV / MP3 / M4A / OGG / CAF", "WAV / MP3 / M4A / OGG / CAF"))
                                    .font(.system(size: 12))
                                    .foregroundStyle(p.textSecondary)
                            }
                            Spacer(minLength: 6)
                            Button(customName == nil ? L10n.t("选择音频", "Choose") : L10n.t("更换", "Change")) {
                                RokBotHaptics.tick()
                                showCustomSoundImporter = true
                            }
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                            .padding(.horizontal, 10)
                            .frame(height: 28)
                            .background(p.bgSurface2)
                            .clipShape(Capsule())
                            .buttonStyle(.plain)
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 10)
                        .contentShape(Rectangle())
                        .onTapGesture {
                            guard playSound, customName != nil else { return }
                            RokBotHaptics.tick()
                            playCustomSound()
                            Task { await updateSound("custom") }
                        }

                        if customName != nil {
                            RokBotDivider()
                            HStack(spacing: 12) {
                                Button {
                                    guard playSound else { return }
                                    RokBotHaptics.tick()
                                    playCustomSound()
                                    Task { await updateSound("custom") }
                                } label: {
                                    HStack(spacing: 6) {
                                        Image(systemName: isPlayingCustom ? "speaker.wave.2.fill" : (isCustomSelected ? "checkmark" : "play.fill"))
                                            .font(.system(size: 12.5, weight: .semibold))
                                        Text(isCustomSelected ? L10n.t("已启用 · 试听", "Active · Preview") : L10n.t("启用并试听", "Use & Preview"))
                                            .font(.system(size: 13, weight: .medium))
                                    }
                                    .foregroundStyle(isCustomSelected ? p.accent : p.textPrimary)
                                }
                                .buttonStyle(.plain)
                                .disabled(!playSound)

                                Spacer()

                                Button {
                                    RokBotHaptics.tick()
                                    LocalNotificationManager.shared.clearCustomSound()
                                    selectedSound = LocalNotificationManager.shared.selectedSound
                                } label: {
                                    Text(L10n.t("移除", "Remove"))
                                        .font(.system(size: 13, weight: .medium))
                                        .foregroundStyle(p.danger)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.horizontal, 16)
                            .frame(minHeight: 40)
                        }
                    }
                }
                .opacity(playSound ? 1.0 : 0.45)

                Text(L10n.t("推送测试", "Push test"))
                    .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
                    .foregroundStyle(p.textSecondary)
                    .padding(.leading, 6)

                RokBotCardGroup {
                    Button {
                        Task { await runTestPush() }
                    } label: {
                        HStack(spacing: 12) {
                            Image(systemName: "bell.badge")
                                .font(.system(size: 16))
                                .foregroundStyle(p.textPrimary)
                                .frame(width: 22)
                            Text(isSendingTestPush
                                 ? L10n.t("正在发送测试通知…", "Sending test notification…")
                                 : L10n.t("发送测试通知", "Send test notification"))
                                .font(.system(size: RokBotType.navRowSize))
                                .foregroundStyle(p.textPrimary)
                            Spacer()
                            if isSendingTestPush {
                                ProgressView()
                                    .scaleEffect(0.8)
                            } else if let status = testPushStatus {
                                Text(status.message)
                                    .font(.system(size: 12, weight: .semibold))
                                    .foregroundStyle(status.ok ? p.success : p.danger)
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 3)
                                    .background((status.ok ? p.success : p.danger).opacity(0.12))
                                    .clipShape(Capsule())
                            }
                        }
                        .padding(.horizontal, 16)
                        .frame(minHeight: RokBotSize.rowMin)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isSendingTestPush)
                }
            }
            .padding(16)
        }
        .background(p.bgPaper.ignoresSafeArea())
        .navigationTitle(L10n.t("通知与音效", "Notifications & Sound"))
        .navigationBarTitleDisplayMode(.inline)
        .onDisappear {
            stopPreviewSound()
        }
        .fileImporter(
            isPresented: $showCustomSoundImporter,
            allowedContentTypes: [.audio],
            allowsMultipleSelection: false
        ) { result in
            switch result {
            case .success(let urls):
                guard let url = urls.first else { return }
                Task {
                    saving = true
                    errorMessage = nil
                    defer { saving = false }
                    do {
                        _ = try await LocalNotificationManager.shared.importCustomSound(from: url)
                        selectedSound = LocalNotificationManager.shared.selectedSound
                        playCustomSound()
                        RokBotHaptics.confirm()
                    } catch {
                        RokBotHaptics.reject()
                        errorMessage = error.localizedDescription
                    }
                }
            case .failure(let error):
                errorMessage = error.localizedDescription
            }
        }
    }

    private func updatePlaySound(_ enabled: Bool) async {
        playSound = enabled
        if !enabled {
            stopPreviewSound()
        }
        LocalNotificationManager.shared.setPlaySound(enabled)
        saving = true
        errorMessage = nil
        defer { saving = false }
        // Best-effort sync to Host: Legacy Host rejects sound/playSound fields with 400, never revert local choice.
        _ = try? await session.http.updateNotificationSettings(playSound: enabled)
        RokBotHaptics.confirm()
    }

    private func updateSound(_ key: String) async {
        LocalNotificationManager.shared.setSelectedSound(key)
        selectedSound = LocalNotificationManager.shared.selectedSound
        saving = true
        errorMessage = nil
        defer { saving = false }
        if selectedSound != "custom" {
            _ = try? await session.http.updateNotificationSettings(sound: selectedSound)
        }
    }

    private func configurePreviewAudioSession(completion: (@MainActor @Sendable () -> Void)? = nil) {
        guard !session.voiceCall.isCallActive else {
            previewAudioSessionActive = false
            completion?()
            return
        }
        let enqueued = session.voiceCall.enqueueAudioSessionPreviewIfCallInactive(
            eventName: "notifPreview.activate",
            work: {
                let audioSession = AVAudioSession.sharedInstance()
                try? audioSession.setCategory(.ambient, options: [.mixWithOthers])
                try? audioSession.setActive(true)
            },
            onComplete: completion
        )
        if !enqueued {
            previewAudioSessionActive = false
        }
    }

    private func deactivatePreviewAudioSession() {
        guard !session.voiceCall.isCallActive else { return }
        session.voiceCall.enqueueAudioSessionPreviewIfCallInactive(
            eventName: "notifPreview.deactivate",
            work: {
                try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
            }
        )
    }

    private func stopPreviewSound() {
        playIndicatorTask?.cancel()
        playIndicatorTask = nil
        player?.stop()
        player = nil
        playingSoundKey = nil
        if previewAudioSessionActive {
            previewAudioSessionActive = false
            deactivatePreviewAudioSession()
        }
    }

    private func playCustomSound() {
        guard let url = LocalNotificationManager.shared.customSoundURL else { return }
        playSoundFile(url: url, key: "custom")
    }

    private func playBundledSound(named name: String) {
        let normalized = NotificationSoundCatalog.normalize(name)
        guard let url = Bundle.main.url(forResource: normalized, withExtension: "wav") else { return }
        playSoundFile(url: url, key: normalized)
    }

    private func playSoundFile(url: URL, key: String) {
        playIndicatorTask?.cancel()
        playIndicatorTask = nil
        player?.stop()
        player = nil
        playingSoundKey = key
        previewAudioSessionActive = !session.voiceCall.isCallActive
        configurePreviewAudioSession {
            guard playingSoundKey == key else { return }
            var durationSec: Double = 1.2
            if let audio = try? AVAudioPlayer(contentsOf: url) {
                audio.volume = 0.85
                player = audio
                if audio.duration > 0 { durationSec = max(0.8, audio.duration) }
                audio.play()
            }
            playIndicatorTask = Task {
                try? await Task.sleep(for: .seconds(durationSec))
                if !Task.isCancelled && playingSoundKey == key {
                    stopPreviewSound()
                }
            }
        }
    }

    private func mutateNotifications(_ enabled: Bool) async {
        let prev = notificationsEnabled
        notificationsEnabled = enabled
        savingNotif = true
        errorMessage = nil
        defer { savingNotif = false }
        do {
            let updated = try await session.http.setHostSettings(["notifications": .object(["isEnabled": .bool(enabled)])])
            session.home.updateSettings(updated)
            notificationsEnabled = updated.notificationsEnabled
            RokBotHaptics.confirm()
        } catch {
            notificationsEnabled = prev
            RokBotHaptics.reject()
            errorMessage = error.localizedDescription
            session.showToast(L10n.t("更新通知开关失败：\(error.localizedDescription)", "Failed to update notifications: \(error.localizedDescription)"))
        }
    }

    private func mutateNotificationFrequency(_ freq: String) async {
        let prev = notificationFrequency
        notificationFrequency = freq
        savingFreq = true
        errorMessage = nil
        defer { savingFreq = false }
        do {
            let updated = try await session.http.updateNotificationSettings(frequency: freq)
            notificationFrequency = updated.frequency
            RokBotHaptics.confirm()
        } catch {
            notificationFrequency = prev
            RokBotHaptics.reject()
            errorMessage = error.localizedDescription
            session.showToast(L10n.t("更新通知频率失败：\(error.localizedDescription)", "Failed to update frequency: \(error.localizedDescription)"))
        }
    }

    private func runTestPush() async {
        guard !isSendingTestPush else { return }
        isSendingTestPush = true
        testPushStatus = nil
        defer { isSendingTestPush = false }
        do {
            let res = try await session.http.sendTestPush()
            let notifId = res["notificationId"]?.string ?? "test-\(Int(Date().timeIntervalSince1970))"
            await LocalNotificationManager.shared.requestAuthorizationIfNeeded()
            LocalNotificationManager.shared.deliverLocal(
                id: notifId,
                title: "Test Notification",
                body: L10n.t("来自 RokBot Host 的推送测试提醒", "Push delivery check from RokBot Host"),
                agentId: session.home.agents.first?.id ?? "main",
                type: "test"
            )
            RokBotHaptics.confirm()
            testPushStatus = (true, L10n.t("已发送 ✓", "Sent ✓"))
            session.showToast(L10n.t("测试通知已发送", "Test notification sent"))
        } catch {
            RokBotHaptics.reject()
            testPushStatus = (false, L10n.t("发送失败", "Failed"))
            errorMessage = error.localizedDescription
        }
    }
}

// MARK: - Auto Review Settings View

private struct AutoReviewSettingsView: View {
    @Bindable var vm: SettingsViewModel
    let session: AppSessionViewModel
    @Binding var autoReviewEnabled: Bool
    @Binding var localToolPermission: String
    @Binding var highRiskCommandApprovalEnabled: Bool
    let isAdminRole: Bool

    @Environment(\.colorScheme) private var scheme
    @State private var savingAutoReview = false
    @State private var savingToolPerm = false
    @State private var savingHighRiskApproval = false
    @State private var errorMessage: String? = nil

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let errorMessage {
                    Text(errorMessage)
                        .font(.system(size: 13))
                        .foregroundStyle(p.danger)
                        .padding(12)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(p.danger.opacity(0.1))
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                }

                Text(L10n.t("审查与权限", "Review & Permissions"))
                    .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
                    .foregroundStyle(p.textSecondary)
                    .padding(.leading, 6)

                RokBotCardGroup {
                    HStack(spacing: 12) {
                        Image(systemName: "checkmark.shield")
                            .font(.system(size: 16))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 22)
                        Text(L10n.t("自动审查", "Auto review"))
                            .font(.system(size: RokBotType.navRowSize))
                            .foregroundStyle(p.textPrimary)
                        Spacer()
                        Toggle("", isOn: Binding(
                            get: { autoReviewEnabled },
                            set: { next in Task { await mutateAutoReview(next) } }
                        ))
                        .labelsHidden()
                        .toggleStyle(RokBotMonochromeToggleStyle())
                        .disabled(savingAutoReview)
                    }
                    .padding(.horizontal, 16)
                    .frame(minHeight: RokBotSize.rowMin)

                    RokBotDivider()

                    HStack(spacing: 12) {
                        Image(systemName: "slider.horizontal.3")
                            .font(.system(size: 16))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 22)
                        RokBotDropdownSelect(
                            title: L10n.t("本地工具权限", "Local tool permission"),
                            selection: Binding(
                                get: { localToolPermission },
                                set: { next in Task { await mutateToolPermission(next) } }
                            ),
                            options: [
                                RokBotDropdownOption(value: "ask", label: L10n.t("始终询问", "Ask")),
                                RokBotDropdownOption(value: "always", label: L10n.t("始终允许", "Always")),
                                RokBotDropdownOption(value: "never", label: L10n.t("从不", "Never")),
                            ]
                        )
                        .disabled(savingToolPerm)
                    }
                    .padding(.horizontal, 16)
                    .frame(minHeight: RokBotSize.rowMin)

                    if isAdminRole {
                        RokBotDivider()

                        HStack(spacing: 12) {
                            Image(systemName: "exclamationmark.shield")
                                .font(.system(size: 16))
                                .foregroundStyle(p.textPrimary)
                                .frame(width: 22)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(L10n.t("高危命令二次审批", "High-risk command approval"))
                                    .font(.system(size: RokBotType.navRowSize))
                                    .foregroundStyle(p.textPrimary)
                                Text(L10n.t("仅管理员 · 拦截 rm -rf、sudo 等高危命令", "Admin only · Confirm rm -rf, sudo & high-risk shells"))
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(p.textMuted)
                            }
                            Spacer()
                            Toggle("", isOn: Binding(
                                get: { highRiskCommandApprovalEnabled },
                                set: { next in Task { await mutateHighRiskCommandApproval(next) } }
                            ))
                            .labelsHidden()
                            .toggleStyle(RokBotMonochromeToggleStyle())
                            .disabled(savingHighRiskApproval)
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 8)
                        .frame(minHeight: RokBotSize.rowMin)
                    }
                }
            }
            .padding(16)
        }
        .background(p.bgPaper.ignoresSafeArea())
        .navigationTitle(L10n.t("自动审查", "Auto Review"))
        .navigationBarTitleDisplayMode(.inline)
    }

    private func mutateAutoReview(_ enabled: Bool) async {
        let prev = autoReviewEnabled
        autoReviewEnabled = enabled
        savingAutoReview = true
        errorMessage = nil
        defer { savingAutoReview = false }
        do {
            var autoObj = vm.hostSettings.raw["autoReviewInstructions"]?.object ?? [:]
            autoObj["isEnabled"] = .bool(enabled)
            let updated = try await session.http.setHostSettings(["autoReviewInstructions": .object(autoObj)])
            session.home.updateSettings(updated)
            autoReviewEnabled = updated.autoReviewEnabled
            RokBotHaptics.confirm()
        } catch {
            autoReviewEnabled = prev
            RokBotHaptics.reject()
            let msg = L10n.t("更新自动审查失败：\(error.localizedDescription)", "Failed to update auto review: \(error.localizedDescription)")
            errorMessage = msg
            session.showToast(msg)
        }
    }

    private func mutateToolPermission(_ mode: String) async {
        let prev = localToolPermission
        localToolPermission = mode
        savingToolPerm = true
        errorMessage = nil
        defer { savingToolPerm = false }
        do {
            let updated = try await session.http.setHostSettings(["localToolPermission": .string(mode)])
            session.home.updateSettings(updated)
            localToolPermission = updated.localToolPermission
            RokBotHaptics.confirm()
        } catch {
            localToolPermission = prev
            RokBotHaptics.reject()
            let msg = L10n.t("更新权限失败：\(error.localizedDescription)", "Failed to update tool permission: \(error.localizedDescription)")
            errorMessage = msg
            session.showToast(msg)
        }
    }

    private func mutateHighRiskCommandApproval(_ enabled: Bool) async {
        let prev = highRiskCommandApprovalEnabled
        highRiskCommandApprovalEnabled = enabled
        savingHighRiskApproval = true
        errorMessage = nil
        defer { savingHighRiskApproval = false }
        do {
            let updated = try await session.http.setHostSettings(["highRiskCommandApprovalEnabled": .bool(enabled)])
            session.home.updateSettings(updated)
            highRiskCommandApprovalEnabled = updated.highRiskCommandApprovalEnabled
            RokBotHaptics.confirm()
        } catch {
            highRiskCommandApprovalEnabled = prev
            RokBotHaptics.reject()
            let msg = L10n.t("更新高危命令审批失败：\(error.localizedDescription)", "Failed to update high-risk command approval: \(error.localizedDescription)")
            errorMessage = msg
            session.showToast(msg)
        }
    }
}

// MARK: - Remaining Subpages (Usage, Models, Computers, Context, Library, Plugins, Proactive, Migrate, Connection, Updates, About)

private struct UsageSettingsView: View {
    @Bindable var vm: SettingsViewModel
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        RokBotUsageContentView(
            session: nil,
            settingsVM: vm,
            initialAgentId: nil,
            onDismiss: { dismiss() }
        )
    }
}

struct RokBotUsageContentView: View {
    let session: AppSessionViewModel?
    let settingsVM: SettingsViewModel?
    let initialAgentId: String?
    let onDismiss: () -> Void

    @Environment(\.colorScheme) private var scheme
    @State private var range = "7d"
    @State private var scopeMode = "self"
    @State private var chartMode = "model"
    @State private var isLoading = true
    @State private var isExporting = false
    @State private var errorMessage: String?
    @State private var report: UsageReportState?
    @State private var selectedLabel: String?
    @State private var shareFileURL: URL?
    @State private var showShareSheet = false

    private var activeHTTP: RokBotHTTPClient? {
        session?.http
    }

    private var isMember: Bool {
        false
    }

    private var chartPalette: [Color] {
        scheme == .dark
            ? [Color(rokHex: "#4DA3FF"), Color(rokHex: "#4CD964"), Color(rokHex: "#FFB340"), Color(rokHex: "#C77DFF"), Color(rokHex: "#FF6961"), Color(rokHex: "#64D2FF")]
            : [Color(rokHex: "#0A84FF"), Color(rokHex: "#34C759"), Color(rokHex: "#FF9500"), Color(rokHex: "#AF52DE"), Color(rokHex: "#FF3B30"), Color(rokHex: "#5AC8FA")]
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let pageBg = scheme == .dark ? p.bgPaper : p.bgSidebar

        VStack(spacing: 0) {
            // Custom RokBot header matching Android UsageScreen
            HStack(spacing: 10) {
                CircleIconButton(systemName: "chevron.left", accessibilityLabel: L10n.t("返回", "Back")) {
                    onDismiss()
                }
                Text(L10n.t("用量统计", "Usage"))
                    .font(.system(size: 19, weight: .bold))
                    .foregroundStyle(p.textPrimary)
                Spacer()
                CircleIconButton(systemName: "arrow.down.to.line", accessibilityLabel: L10n.t("导出 CSV", "Export CSV")) {
                    Task { await exportCSV() }
                }
                .disabled(isExporting || report == nil)
                CircleIconButton(systemName: "arrow.clockwise", accessibilityLabel: L10n.t("刷新", "Refresh")) {
                    Task { await fetchUsage() }
                }
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 8)
            .background(pageBg)

            // Pinned period tabs directly beneath top bar while scrolling
            RokBotSegmentedTabs(
                options: [
                    RokBotSegmentedTabOption(value: "today", label: L10n.t("今天", "Today")),
                    RokBotSegmentedTabOption(value: "7d", label: L10n.t("7天", "7d")),
                    RokBotSegmentedTabOption(value: "30d", label: L10n.t("30天", "30d")),
                    RokBotSegmentedTabOption(value: "all", label: L10n.t("全部", "All")),
                ],
                selection: $range,
                accentColor: p.textPrimary,
                isCompact: true
            )
            .padding(.horizontal, 16)
            .padding(.bottom, 10)
            .background(pageBg)
            .onChange(of: range) { _, _ in
                selectedLabel = nil
                Task { await fetchUsage() }
            }

            Rectangle().fill(p.borderSubtle).frame(height: 0.6)

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if !isMember && (report?.canViewAllUsers == true) {
                        HStack(spacing: 8) {
                            scopePill(key: "self", label: L10n.t("我的", "Mine"), palette: p)
                            scopePill(key: "all", label: L10n.t("全部用户", "All users"), palette: p)
                        }
                    }

                    if isLoading && report == nil {
                        HStack {
                            Spacer()
                            ProgressView().tint(p.textPrimary)
                            Spacer()
                        }
                        .padding(.vertical, 48)
                    } else if let errorMessage, report == nil {
                        VStack(alignment: .leading, spacing: 10) {
                            Text(errorMessage)
                                .font(.system(size: 13))
                                .foregroundStyle(p.danger)
                            Button {
                                Task { await fetchUsage() }
                            } label: {
                                Text(L10n.t("重试", "Retry"))
                                    .font(.system(size: 13.5, weight: .semibold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 14)
                                    .padding(.vertical, 8)
                                    .background(p.danger)
                                    .clipShape(Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(16)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(p.danger.opacity(0.10))
                        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
                    } else {
                        let data = report ?? UsageReportState()

                        // 3 equal-width KPI cards matching Android UsageScreen
                        HStack(spacing: 8) {
                            kpiCard(
                                label: "Tokens",
                                value: formatCompactInt(data.tokens),
                                deltaPct: pctDelta(Double(data.tokens), data.prevTokens.map(Double.init)),
                                palette: p
                            )
                            kpiCard(
                                label: L10n.t("费用", "Cost"),
                                value: formatUsd(data.costUsd),
                                deltaPct: pctDelta(data.costUsd, data.prevCostUsd),
                                palette: p
                            )
                            kpiCard(
                                label: L10n.t("请求数", "Requests"),
                                value: formatCompactInt(data.requests),
                                deltaPct: pctDelta(Double(data.requests), data.prevRequests.map(Double.init)),
                                palette: p
                            )
                        }

                        // Chart mode tabs
                        RokBotSegmentedTabs(
                            options: [
                                RokBotSegmentedTabOption(value: "model", label: L10n.t("按模型", "By model")),
                                RokBotSegmentedTabOption(value: "kind", label: L10n.t("按类型", "By type")),
                                RokBotSegmentedTabOption(value: "requests", label: L10n.t("请求量", "Requests")),
                            ],
                            selection: $chartMode,
                            accentColor: p.textPrimary,
                            isCompact: true
                        )
                        .onChange(of: chartMode) { _, _ in selectedLabel = nil }

                        // Interactive stacked bar chart card
                        chartCard(data: data, palette: p)

                        // Breakdown card (model or kind)
                        let activeBreakdown = chartMode == "kind" ? data.kinds : data.models
                        if !activeBreakdown.isEmpty {
                            Text(chartMode == "kind" ? L10n.t("分类明细", "Breakdown by type") : L10n.t("模型明细", "Breakdown by model"))
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(p.textMuted)
                                .padding(.horizontal, 4)
                                .padding(.top, 4)

                            let maxVal = max(Int64(1), activeBreakdown.map(\.totalTokens).max() ?? 1)
                            RokBotCardGroup {
                                ForEach(Array(activeBreakdown.enumerated()), id: \.element.id) { idx, row in
                                    let dotColor = chartPalette[idx % chartPalette.count]
                                    VStack(spacing: 6) {
                                        HStack(spacing: 8) {
                                            Circle().fill(dotColor).frame(width: 9, height: 9)
                                            Text(row.label)
                                                .font(.system(size: 14, weight: .medium))
                                                .foregroundStyle(p.textPrimary)
                                                .lineLimit(1)
                                            Spacer(minLength: 6)
                                            Text("\(formatCompactInt(row.totalTokens)) tok · \(formatUsd(row.totalCostUsd))")
                                                .font(.system(size: 12))
                                                .foregroundStyle(p.textSecondary)
                                                .monospacedDigit()
                                        }
                                        GeometryReader { geo in
                                            let frac = max(0.02, min(1.0, Double(row.totalTokens) / Double(maxVal)))
                                            ZStack(alignment: .leading) {
                                                RoundedRectangle(cornerRadius: 3).fill(p.bgSurface2)
                                                RoundedRectangle(cornerRadius: 3)
                                                    .fill(dotColor)
                                                    .frame(width: geo.size.width * frac)
                                            }
                                        }
                                        .frame(height: 5)
                                    }
                                    .padding(.horizontal, 16)
                                    .padding(.vertical, 12)
                                    if idx < activeBreakdown.count - 1 { RokBotDivider() }
                                }
                            }
                        }

                        // By-Bot breakdown card
                        if !data.agents.isEmpty {
                            Text(L10n.t("按 Bot 统计", "By Bot"))
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(p.textMuted)
                                .padding(.horizontal, 4)
                                .padding(.top, 4)

                            RokBotCardGroup {
                                ForEach(Array(data.agents.enumerated()), id: \.element.id) { idx, bot in
                                    HStack(spacing: 10) {
                                        VStack(alignment: .leading, spacing: 2) {
                                            Text(bot.agentName.isEmpty ? bot.agentId : bot.agentName)
                                                .font(.system(size: 14, weight: .medium))
                                                .foregroundStyle(p.textPrimary)
                                                .lineLimit(1)
                                            Text("\(formatCompactInt(bot.requests)) \(L10n.t("次请求", "requests"))")
                                                .font(.system(size: 12))
                                                .foregroundStyle(p.textMuted)
                                        }
                                        Spacer()
                                        VStack(alignment: .trailing, spacing: 2) {
                                            Text(formatCompactInt(bot.tokens))
                                                .font(.system(size: 14, weight: .semibold))
                                                .foregroundStyle(p.textPrimary)
                                                .monospacedDigit()
                                            Text(formatUsd(bot.costUsd))
                                                .font(.system(size: 12))
                                                .foregroundStyle(p.textSecondary)
                                                .monospacedDigit()
                                        }
                                    }
                                    .padding(.horizontal, 16)
                                    .padding(.vertical, 12)
                                    if idx < data.agents.count - 1 { RokBotDivider() }
                                }
                            }
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 12)
                .padding(.bottom, 36)
            }
        }
        .background(pageBg.ignoresSafeArea())
        .navigationBarHidden(true)
        .task(id: "\(range)|\(scopeMode)|\(initialAgentId ?? "")") {
            await fetchUsage()
        }
        .sheet(isPresented: $showShareSheet) {
            if let shareFileURL {
                UsageCSVShareSheet(url: shareFileURL)
            }
        }
    }

    private struct UsageCSVShareSheet: UIViewControllerRepresentable {
        let url: URL
        func makeUIViewController(context: Context) -> UIActivityViewController {
            UIActivityViewController(activityItems: [url], applicationActivities: nil)
        }
        func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
    }

    private func scopePill(key: String, label: String, palette p: RokBotPalette) -> some View {
        let selected = scopeMode == key
        return Button {
            if scopeMode != key {
                RokBotHaptics.tick()
                scopeMode = key
            }
        } label: {
            Text(label)
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(selected ? p.bgPaper : p.textSecondary)
                .padding(.horizontal, 12)
                .padding(.vertical, 6)
                .background(selected ? p.textPrimary : p.bgPaper)
                .clipShape(Capsule())
                .overlay(Capsule().stroke(selected ? p.textPrimary : p.border, lineWidth: 1))
        }
        .buttonStyle(.plain)
    }

    private func kpiCard(label: String, value: String, deltaPct: Double?, palette p: RokBotPalette) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            Text(label)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(p.textMuted)
                .lineLimit(1)
            Text(value)
                .font(.system(size: 17, weight: .bold))
                .foregroundStyle(p.textPrimary)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
                .monospacedDigit()
            if let deltaPct {
                let up = deltaPct >= 0
                let sign = up ? "+" : ""
                Text("\(sign)\(Int(deltaPct.rounded()))%")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundStyle(up ? p.textSecondary : p.success)
                    .monospacedDigit()
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous).stroke(p.border, lineWidth: 0.8))
    }

    private func chartCard(data: UsageReportState, palette p: RokBotPalette) -> some View {
        let selectedBucket = selectedLabel.flatMap { lbl in data.buckets.first { $0.label == lbl } }
        return VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(
                    chartMode == "requests"
                        ? L10n.t("请求趋势", "Request trend")
                        : L10n.t("Token 分布", "Token trend")
                )
                .font(.system(size: 14, weight: .bold))
                .foregroundStyle(p.textPrimary)
                Spacer()
                if let b = selectedBucket {
                    Text("\(b.label) · \(chartMode == "requests" ? "\(b.totalRequests)" : formatCompactInt(b.totalTokens)) · \(formatUsd(b.totalCostUsd))")
                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .foregroundStyle(p.textPrimary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 4)
                        .background(p.bgSurface2)
                        .clipShape(Capsule())
                } else if !data.buckets.isEmpty {
                    Text(L10n.t("滑动图表查看明细", "Scrub chart to inspect"))
                        .font(.system(size: 11))
                        .foregroundStyle(p.textMuted)
                }
            }

            if data.buckets.isEmpty {
                Text(L10n.t("暂无明细数据", "No series data"))
                    .font(.caption)
                    .foregroundStyle(p.textSecondary)
                    .frame(height: 160)
                    .frame(maxWidth: .infinity)
            } else {
                Chart {
                    ForEach(data.buckets) { pt in
                        let val: Double = chartMode == "requests" ? Double(pt.totalRequests) : Double(pt.totalTokens)
                        let color = chartMode == "requests" ? chartPalette[1] : chartPalette[0]
                        BarMark(
                            x: .value("Time", pt.label),
                            y: .value("Value", val)
                        )
                        .foregroundStyle(selectedLabel == nil || selectedLabel == pt.label ? color : color.opacity(0.35))
                        .cornerRadius(3)
                    }
                    if let selectedLabel {
                        RuleMark(x: .value("Selected", selectedLabel))
                            .foregroundStyle(p.textMuted.opacity(0.45))
                            .lineStyle(StrokeStyle(lineWidth: 1, dash: [4, 3]))
                    }
                }
                .chartXSelection(value: $selectedLabel)
                .onChange(of: selectedLabel) { oldVal, newVal in
                    if newVal != nil && newVal != oldVal {
                        RokBotHaptics.tick()
                    }
                }
                .frame(height: 200)
            }
        }
        .padding(16)
        .background(p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous).stroke(p.border, lineWidth: 0.8))
    }

    private func fetchUsage() async {
        isLoading = true
        errorMessage = nil
        do {
            if let settingsVM {
                report = try await settingsVM.fetchUsageReport(range: range, scope: scopeMode, agentId: initialAgentId)
            } else if let http = activeHTTP {
                do {
                    let json = try await http.getUsageReport(range: range, scope: scopeMode, agentId: initialAgentId)
                    report = UsageReportParser.parse(json, requestedScope: scopeMode, usedLegacyFallback: false)
                } catch let err as RokBotError where err.statusCode == 404 {
                    let legacy = try await http.getUsage(period: range)
                    report = UsageReportParser.parse(legacy, requestedScope: scopeMode, usedLegacyFallback: true)
                }
            }
        } catch {
            errorMessage = error.localizedDescription
        }
        isLoading = false
    }

    private func exportCSV() async {
        guard let report else { return }
        isExporting = true
        defer { isExporting = false }
        let csv: String
        if let http = activeHTTP, !report.usedLegacyFallback,
           let remote = try? await http.getUsageReportCSV(range: range, scope: scopeMode, agentId: initialAgentId),
           !remote.isEmpty {
            csv = remote
        } else {
            csv = report.toCSV()
        }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("rokbot-usage-\(range).csv")
        if (try? csv.write(to: url, atomically: true, encoding: .utf8)) != nil {
            shareFileURL = url
            showShareSheet = true
        }
    }

    private func pctDelta(_ current: Double, _ prev: Double?) -> Double? {
        guard let prev, prev > 0 else { return nil }
        let pct = ((current - prev) / prev) * 100.0
        return abs(pct) < 0.5 ? 0 : pct
    }

    private func formatCompactInt(_ v: Int64) -> String {
        let absVal = Double(abs(v))
        let val = Double(v)
        if L10n.isChinese {
            if absVal >= 100_000_000 {
                return "\(String(format: "%.2f", val / 100_000_000).replacingOccurrences(of: #"\.?0+$"#, with: "", options: .regularExpression))亿"
            }
            if absVal >= 10_000 {
                let s = absVal >= 1_000_000 ? String(format: "%.0f", val / 10_000) : String(format: "%.1f", val / 10_000).replacingOccurrences(of: ".0", with: "")
                return "\(s)万"
            }
            return "\(v)"
        }
        if absVal >= 1_000_000_000 {
            return "\(String(format: "%.2f", val / 1_000_000_000).replacingOccurrences(of: #"\.?0+$"#, with: "", options: .regularExpression))B"
        }
        if absVal >= 1_000_000 {
            return "\(String(format: "%.1f", val / 1_000_000).replacingOccurrences(of: #"\.0$"#, with: "", options: .regularExpression))M"
        }
        if absVal >= 1_000 {
            return "\(String(format: "%.1f", val / 1_000).replacingOccurrences(of: #"\.0$"#, with: "", options: .regularExpression))K"
        }
        return "\(v)"
    }

    private func formatUsd(_ v: Double) -> String {
        if v <= 0 { return "$0.00" }
        if v < 0.01 { return String(format: "$%.4f", v) }
        return String(format: "$%.2f", v)
    }
}

private struct ModelsSettingsView: View {
    @Bindable var vm: SettingsViewModel
    let session: AppSessionViewModel
    @Environment(\.colorScheme) private var scheme
    @State private var isLoading = false
    @State private var isTesting = false
    @State private var isReloading = false
    @State private var isSwitchingRoute = false
    @State private var testOutput: String?
    @State private var statusBanner: String?
    @State private var error: String?
    @State private var modelSearch = ""
    @State private var modelScope: HostModelFilterScope = .all
    @State private var expandedProviderIds: Set<String> = []
    @State private var favoriteModels: Set<String> = HostModelPickerCore.loadFavorites()
    @State private var catalogByProvider: [String: [HostModelCatalogItem]] = [:]
    @State private var showDefaultPicker = false
    @State private var scenariosExpanded = false
    @State private var activeScenario: (key: String, zh: String, en: String)? = nil
    @State private var botModelsExpanded = false
    @State private var activeBotPicker: AgentSummary? = nil
    @State private var activeBotVoicePicker: AgentSummary? = nil

    private let scenarioList: [(key: String, zh: String, en: String)] = [
        ("suggestions", "输入建议", "Suggestions"),
        ("summarization", "对话摘要", "Summarization"),
        ("memoryExtraction", "记忆提取", "Memory Extraction"),
        ("autoReview", "自动审核", "Auto Review"),
        ("subagent", "子代理", "Subagent"),
        ("automation", "自动化任务", "Automation"),
        ("voiceCall", "语音通话", "Voice Call"),
    ]

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if let summary = vm.modelSummary {
                    summaryContent(summary: summary, palette: p)
                } else if isLoading {
                    RokBotCardGroup {
                        HStack {
                            Spacer()
                            ProgressView()
                                .padding(.vertical, 24)
                            Spacer()
                        }
                    }
                } else {
                    RokBotCardGroup {
                        VStack(spacing: 10) {
                            Text(L10n.t("无法加载模型摘要", "Could not load model summary"))
                                .font(.system(size: 14, weight: .medium))
                                .foregroundStyle(p.textSecondary)
                            Button(L10n.t("重试", "Retry")) {
                                Task { await load() }
                            }
                            .buttonStyle(.bordered)
                        }
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, 20)
                    }
                }

                if let error {
                    Text(error)
                        .font(.system(size: 13))
                        .foregroundStyle(p.danger)
                        .padding(.horizontal, 6)
                }
            }
            .padding(16)
        }
        .background(p.bgPaper.ignoresSafeArea())
        .navigationTitle(L10n.t("模型", "Models"))
        .task {
            await load()
            for prov in vm.configuredProviders where catalogByProvider[prov.id] == nil {
                let items = await vm.fetchCatalogModels(providerId: prov.id)
                if !items.isEmpty { catalogByProvider[prov.id] = items }
            }
        }
        .sheet(isPresented: $showDefaultPicker) {
            if let summary = vm.modelSummary {
                let defProf = summary.profile(for: summary.defaultRoute?.profileId)
                HostModelPickerSheet(
                    title: L10n.t("选择默认模型", "Select Default Model"),
                    profiles: summary.profiles,
                    providers: vm.configuredProviders,
                    catalogByProvider: catalogByProvider,
                    selectedProfileId: summary.defaultRoute?.profileId,
                    defaultProfileId: summary.defaultRoute?.profileId,
                    allowInherit: false,
                    showEffort: (defProf?.supportedEfforts.count ?? 0) > 1,
                    activeEffort: summary.defaultRoute?.effort ?? "default",
                    supportedEfforts: defProf?.supportedEfforts ?? [],
                    onSelectProfile: { pid, effort in
                        guard let pid, !pid.isEmpty else { return false }
                        switchDefaultRoute(profileId: pid, effort: effort)
                        return true
                    },
                    onSelectEffort: { effort in
                        if let pid = summary.defaultRoute?.profileId {
                            switchDefaultRoute(profileId: pid, effort: effort)
                        }
                    },
                    onEnableCustomModel: vm.configuredProviders.isEmpty ? nil : { pvId, mdId, disp, ctx in
                        if let newPid = try? await vm.enableCustomModelProfile(providerId: pvId, modelId: mdId, displayName: disp, contextWindowTokens: ctx) {
                            switchDefaultRoute(profileId: newPid, effort: "default")
                            showDefaultPicker = false
                        }
                    },
                    onRefresh: { await load() }
                )
            }
        }
        .sheet(item: Binding(
            get: { activeScenario.map { ScenarioSheetItem(key: $0.key, zh: $0.zh, en: $0.en) } },
            set: { item in activeScenario = item.map { ($0.key, $0.zh, $0.en) } }
        )) { sc in
            if let summary = vm.modelSummary {
                HostModelPickerSheet(
                    title: L10n.t("选择「\(sc.zh)」模型", "Model for \(sc.en)"),
                    profiles: summary.profiles,
                    providers: vm.configuredProviders,
                    catalogByProvider: catalogByProvider,
                    selectedProfileId: vm.scenarioRoutes[sc.key]?.profileId,
                    defaultProfileId: summary.defaultRoute?.profileId,
                    allowInherit: true,
                    inheritTitle: sc.key == "voiceCall" ? L10n.t("跟随 Bot 模型", "Follow Bot model") : nil,
                    onSelectProfile: { pid, _ in
                        do {
                            try await vm.setScenarioModelRoute(scenarioKey: sc.key, profileId: pid)
                            RokBotHaptics.confirm()
                            return true
                        } catch {
                            RokBotHaptics.reject()
                            self.error = error.localizedDescription
                            return false
                        }
                    },
                    onRefresh: { await load() }
                )
            }
        }
        .sheet(item: $activeBotPicker) { bot in
            if let summary = vm.modelSummary {
                let eff = summary.effectiveRoute(forAgent: bot.id)
                let prof = summary.profile(for: eff.route?.profileId)
                HostModelPickerSheet(
                    title: L10n.t("选择模型", "Select Model"),
                    subtitleTag: bot.name,
                    profiles: summary.profiles,
                    providers: vm.configuredProviders,
                    catalogByProvider: catalogByProvider,
                    selectedProfileId: summary.botRoutes[bot.id]?.profileId,
                    defaultProfileId: summary.defaultRoute?.profileId,
                    allowInherit: true,
                    showEffort: (prof?.supportedEfforts.count ?? 0) > 1,
                    activeEffort: eff.route?.effort ?? "default",
                    supportedEfforts: prof?.supportedEfforts ?? [],
                    onSelectProfile: { pid, effort in
                        do {
                            _ = try await session.switchBotModelRoute(agentId: bot.id, profileId: pid, effort: pid == nil ? nil : effort)
                            RokBotHaptics.confirm()
                            return true
                        } catch {
                            RokBotHaptics.reject()
                            self.error = error.localizedDescription
                            return false
                        }
                    },
                    onSelectEffort: { effort in
                        if let pid = eff.route?.profileId {
                            _ = try? await session.switchBotModelRoute(agentId: bot.id, profileId: pid, effort: effort)
                        }
                    },
                    onRefresh: { await load() }
                )
            }
        }
        .sheet(item: $activeBotVoicePicker) { bot in
            if let summary = vm.modelSummary {
                let globalVoicePid = summary.voiceCallRoute?.profileId ?? vm.scenarioRoutes["voiceCall"]?.profileId
                let hasGlobalVoice = !(globalVoicePid ?? "").isEmpty
                HostModelPickerSheet(
                    title: L10n.t("语音通话模型", "Voice Call Model"),
                    subtitleTag: bot.name,
                    profiles: summary.profiles,
                    providers: vm.configuredProviders,
                    catalogByProvider: catalogByProvider,
                    selectedProfileId: summary.botVoiceRoutes[bot.id]?.profileId,
                    defaultProfileId: summary.botRoutes[bot.id]?.profileId ?? globalVoicePid ?? summary.defaultRoute?.profileId,
                    allowInherit: true,
                    inheritTitle: hasGlobalVoice
                        ? L10n.t("跟随全局通话模型", "Follow global voice model")
                        : L10n.t("跟随 Bot 模型", "Follow Bot model"),
                    showEffort: false,
                    onSelectProfile: { pid, _ in
                        do {
                            _ = try await session.switchBotVoiceModelRoute(agentId: bot.id, profileId: pid)
                            statusBanner = pid == nil
                                ? L10n.t("已恢复跟随 Bot/全局通话模型", "Voice call model reset to inherit")
                                : L10n.t("已更新语音通话模型，下一句生效", "Voice call model updated for next turn")
                            RokBotHaptics.confirm()
                            return true
                        } catch {
                            RokBotHaptics.reject()
                            self.error = error.localizedDescription
                            return false
                        }
                    },
                    onRefresh: { await load() }
                )
            }
        }
    }

    private struct ScenarioSheetItem: Identifiable {
        var id: String { key }
        let key: String
        let zh: String
        let en: String
    }

    @ViewBuilder
    private func summaryContent(summary: ModelSummaryResponse, palette p: RokBotPalette) -> some View {
        let canEdit = summary.canEditDefaultRoute
        let defaultRoute = summary.defaultRoute
        let defaultProfileId = defaultRoute?.profileId
        let activeEffort = defaultRoute?.effort ?? "default"
        let fallbackCount = defaultRoute?.fallbacks.count ?? 0
        let activeProfile = summary.profile(for: defaultProfileId) ?? summary.profiles.first
        let builtModels = HostModelPickerCore.buildGroups(
            profiles: summary.profiles,
            providers: vm.configuredProviders,
            scope: modelScope,
            query: modelSearch,
            favorites: favoriteModels,
            includeCatalog: false
        )
        let groups = builtModels.groups
        let providerMetaById: [String: HostModelProviderInfo] = Dictionary(
            uniqueKeysWithValues: vm.configuredProviders.map { ($0.id, $0) }
        )
        let filterProviders: [HostModelProviderInfo] = {
            var seen = Set<String>()
            var out: [HostModelProviderInfo] = []
            for pr in vm.configuredProviders where seen.insert(pr.id).inserted {
                out.append(pr)
            }
            for g in summary.groupedProfiles() where seen.insert(g.providerId).inserted {
                out.append(HostModelProviderInfo(id: g.providerId, name: g.providerName))
            }
            return out
        }()
        let favCount = summary.profiles.filter { prof in
            let pid = prof.providerId.isEmpty ? "default" : prof.providerId
            return favoriteModels.contains(HostModelPickerCore.favoriteKey(providerId: pid, model: prof.model))
        }.count
        let canToggleAll = modelSearch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && modelScope == .all && !groups.isEmpty
        let allExpanded = canToggleAll && groups.allSatisfy { expandedProviderIds.contains($0.providerId) }

        if !canEdit {
            RokBotCardGroup {
                HStack(spacing: 10) {
                    Image(systemName: "info.circle.fill")
                        .font(.system(size: 16))
                        .foregroundStyle(p.textPrimary)
                    Text(L10n.t(
                        "Host 默认路由仅管理员可更改，但你仍可在 Bot 详情设置中随时切换当前助手的模型。",
                        "Host default route is managed by admins. You can still switch any bot's model inside Bot Settings."
                    ))
                    .font(.system(size: 13))
                    .foregroundStyle(p.textSecondary)
                }
                .padding(14)
            }
        }

        heroModelCard(
            activeProfile: activeProfile,
            defaultProfileId: defaultProfileId,
            activeEffort: activeEffort,
            fallbackCount: fallbackCount,
            canEdit: canEdit,
            providerMetaById: providerMetaById,
            palette: p
        )

        if let statusBanner {
            Text(statusBanner)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(p.success)
                .padding(.horizontal, 6)
        }

        availableModelsHeader(
            totalCount: summary.profiles.count,
            canToggleAll: canToggleAll,
            allExpanded: allExpanded,
            groupIds: groups.map(\.providerId),
            palette: p
        )

        searchAndFilterBar(filterProviders: filterProviders, favCount: favCount, palette: p)

        if groups.isEmpty {
            RokBotCardGroup {
                Text(modelScope == .favorites
                     ? L10n.t("暂无收藏模型，点击右侧星标收藏", "No favorite models yet")
                     : L10n.t("无匹配模型", "No matching models"))
                    .font(.system(size: 14))
                    .foregroundStyle(p.textSecondary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(16)
            }
        } else {
            ForEach(groups) { group in
                providerAccordionCard(
                    group: group,
                    provMeta: providerMetaById[group.providerId],
                    defaultProfileId: defaultProfileId,
                    activeEffort: activeEffort,
                    canEdit: canEdit,
                    palette: p
                )
            }
        }

        if canEdit && !vm.configuredProviders.isEmpty {
            scenarioRoutesCard(summary: summary, palette: p)
        }

        let bots = session.home.agents.filter { !$0.isGroup }
        if !bots.isEmpty {
            perBotModelsCard(summary: summary, bots: bots, palette: p)
        }

        Text(L10n.t(
            "免费 / 本地模型预设与 API Key 请在 Host 管理后台（/admin/）中配置。",
            "Free / local model presets and API keys are configured in Host Admin (/admin/)."
        ))
        .font(.system(size: 12))
        .foregroundStyle(p.textMuted)
        .padding(.horizontal, 6)
    }

    @ViewBuilder
    private func heroModelCard(
        activeProfile: ModelSummaryProfile?,
        defaultProfileId: String?,
        activeEffort: String,
        fallbackCount: Int,
        canEdit: Bool,
        providerMetaById: [String: HostModelProviderInfo],
        palette p: RokBotPalette
    ) -> some View {
        RokBotCardGroup {
            VStack(alignment: .leading, spacing: 12) {
                if let activeProfile {
                    let activeProvider = providerMetaById[activeProfile.providerId]
                    let activeProvName = activeProvider?.name ?? activeProfile.providerName
                    let activeBrandKey = HostModelPickerCore.resolveProfileBrandKey(
                        model: activeProfile.model,
                        profileName: activeProfile.name,
                        providerName: activeProvName,
                        providerBaseUrl: activeProvider?.baseUrl ?? "",
                        oauthProviderId: activeProvider?.oauthProviderId ?? ""
                    )
                    let activeCtx = HostModelPickerCore.formatShortContext(activeProfile.contextWindowTokens)
                    let activeDisplayName = HostModelPickerCore.displayModelName(
                        profileName: activeProfile.name,
                        model: activeProfile.model,
                        providerName: activeProvName
                    )

                    HStack(alignment: .center, spacing: 12) {
                        ModelBrandIcon(
                            brandKey: activeBrandKey,
                            fallbackLabel: activeDisplayName,
                            size: 46,
                            framed: true
                        )

                        VStack(alignment: .leading, spacing: 3) {
                            HStack(spacing: 6) {
                                Text(L10n.t("当前默认模型", "Active Default"))
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(p.textMuted)
                                HStack(spacing: 4) {
                                    Circle()
                                        .fill(p.success)
                                        .frame(width: 5, height: 5)
                                    Text(L10n.t("已就绪", "Active"))
                                        .font(.system(size: 10.5, weight: .semibold))
                                        .foregroundStyle(p.success)
                                }
                                .padding(.horizontal, 7)
                                .padding(.vertical, 2)
                                .background(p.success.opacity(0.14))
                                .clipShape(Capsule())
                                if let activeCtx, !activeCtx.isEmpty {
                                    Text(activeCtx)
                                        .font(.system(size: 10, weight: .medium))
                                        .foregroundStyle(p.textSecondary)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(p.bgSurface2)
                                        .clipShape(Capsule())
                                }
                                if activeProfile.authType == "oauth" || activeProfile.authType == "api-key" {
                                    Text(activeProfile.oauthDisplayBadge)
                                        .font(.system(size: 10, weight: .bold))
                                        .foregroundStyle(activeProfile.isOAuthExpiredOrError ? Color.orange : (activeProfile.authType == "oauth" ? p.success : p.textMuted))
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(activeProfile.isOAuthExpiredOrError ? Color.orange.opacity(0.12) : (activeProfile.authType == "oauth" ? p.success.opacity(0.12) : p.bgSurface2))
                                        .clipShape(Capsule())
                                        .lineLimit(1)
                                }
                            }
                            Text(activeDisplayName)
                                .font(.system(size: 17.5, weight: .bold))
                                .foregroundStyle(p.textPrimary)
                                .lineLimit(1)
                            Text(activeProvName.isEmpty ? activeProfile.model : "\(activeProvName) · \(activeProfile.model)")
                                .font(.system(size: 12, design: .monospaced))
                                .foregroundStyle(p.textSecondary)
                                .lineLimit(1)
                            if activeProfile.isOAuthExpiredOrError && canEdit {
                                HStack(spacing: 6) {
                                    Text(L10n.t("已过期", "Expired"))
                                        .font(.system(size: 10, weight: .bold))
                                        .foregroundStyle(p.danger)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 2)
                                        .background(p.danger.opacity(0.14))
                                        .clipShape(Capsule())
                                    refreshOAuthButton(for: activeProfile, palette: p)
                                }
                                .padding(.top, 2)
                            }
                            if fallbackCount > 0 {
                                Text(L10n.t("\(fallbackCount) 个回退", "\(fallbackCount) fallbacks"))
                                    .font(.system(size: 11, weight: .medium))
                                    .foregroundStyle(p.textMuted)
                            }
                        }
                        Spacer(minLength: 0)
                    }

                    if canEdit {
                        heroActionRow(defaultProfileId: defaultProfileId, palette: p)
                    }

                    if canEdit, activeProfile.supportedEfforts.count > 1, let pid = defaultProfileId {
                        RokBotDivider()
                        heroEffortStrip(
                            profileId: pid,
                            efforts: activeProfile.supportedEfforts,
                            activeEffort: activeEffort,
                            palette: p
                        )
                    }

                    if let testOutput {
                        HStack(spacing: 7) {
                            Image(systemName: "checkmark.circle.fill")
                                .font(.system(size: 13.5))
                                .foregroundStyle(p.success)
                            Text(testOutput)
                                .font(.system(size: 12))
                                .foregroundStyle(p.success)
                                .lineLimit(2)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 8)
                        .background(p.success.opacity(0.11))
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                } else {
                    Text(L10n.t("未设置默认模型", "No default model configured"))
                        .font(.system(size: 14))
                        .foregroundStyle(p.textSecondary)
                }
            }
            .padding(16)
        }
    }

    @ViewBuilder
    private func heroActionRow(defaultProfileId: String?, palette p: RokBotPalette) -> some View {
        HStack(spacing: 8) {
            Button {
                RokBotHaptics.tick()
                showDefaultPicker = true
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "arrow.left.arrow.right")
                        .font(.system(size: 12.5, weight: .semibold))
                    Text(L10n.t("切换模型", "Switch Model"))
                        .font(.system(size: 13, weight: .semibold))
                }
                .foregroundStyle(p.accentText)
                .frame(maxWidth: .infinity)
                .frame(height: 38)
                .background(p.accent)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            }
            .buttonStyle(.plain)

            Button {
                guard !isTesting else { return }
                isTesting = true
                testOutput = nil
                error = nil
                Task {
                    defer { isTesting = false }
                    do {
                        testOutput = try await vm.testModel(profileId: defaultProfileId)
                        RokBotHaptics.confirm()
                    } catch {
                        RokBotHaptics.reject()
                        self.error = error.localizedDescription
                    }
                }
            } label: {
                HStack(spacing: 5) {
                    if isTesting {
                        ProgressView().scaleEffect(0.72)
                    } else {
                        Image(systemName: "bolt.fill")
                            .font(.system(size: 12, weight: .semibold))
                    }
                    Text(isTesting ? L10n.t("测试中…", "Testing…") : L10n.t("测试连通", "Test"))
                        .font(.system(size: 13, weight: .medium))
                }
                .foregroundStyle(p.textPrimary)
                .padding(.horizontal, 14)
                .frame(height: 38)
                .background(p.bgSurface2)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.border, lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .disabled(isTesting)

            Button {
                guard !isReloading else { return }
                isReloading = true
                error = nil
                Task {
                    defer { isReloading = false }
                    do {
                        try await vm.forceModelReload()
                        statusBanner = L10n.t("已重载模型配置", "Model config reloaded")
                        RokBotHaptics.confirm()
                    } catch {
                        RokBotHaptics.reject()
                        self.error = error.localizedDescription
                    }
                }
            } label: {
                Group {
                    if isReloading {
                        ProgressView().scaleEffect(0.72)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 13, weight: .semibold))
                    }
                }
                .foregroundStyle(p.textSecondary)
                .frame(width: 38, height: 38)
                .background(p.bgSurface2)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.border, lineWidth: 0.75))
            }
            .buttonStyle(.plain)
            .disabled(isReloading)
            .accessibilityLabel(L10n.t("重载", "Reload"))
        }
    }

    @ViewBuilder
    private func heroEffortStrip(
        profileId pid: String,
        efforts: [String],
        activeEffort: String,
        palette p: RokBotPalette
    ) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(L10n.t("推理强度", "Reasoning effort"))
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(p.textSecondary)
                Spacer()
                Text(ModelSummaryProfile.effortLabel(activeEffort))
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(p.textMuted)
            }
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 3) {
                    ForEach(efforts, id: \.self) { effort in
                        let selected = activeEffort == effort
                        Button {
                            RokBotHaptics.tick()
                            switchDefaultRoute(profileId: pid, effort: effort)
                        } label: {
                            Text(ModelSummaryProfile.effortLabel(effort))
                                .font(.system(size: 12, weight: selected ? .semibold : .medium))
                                .foregroundStyle(selected ? p.textPrimary : p.textMuted)
                                .padding(.horizontal, 12)
                                .padding(.vertical, 6)
                                .background(selected ? p.bgCard : Color.clear)
                                .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
                                .overlay(
                                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                                        .stroke(selected ? p.border.opacity(0.7) : Color.clear, lineWidth: 0.6)
                                )
                        }
                        .buttonStyle(.plain)
                        .disabled(isSwitchingRoute)
                    }
                }
                .padding(3)
            }
            .background(p.bgSurface2)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        }
    }

    @ViewBuilder
    private func availableModelsHeader(
        totalCount: Int,
        canToggleAll: Bool,
        allExpanded: Bool,
        groupIds: [String],
        palette p: RokBotPalette
    ) -> some View {
        HStack(spacing: 8) {
            Text(L10n.t("可用模型", "Available Models"))
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(p.textSecondary)
            Text("\(totalCount)")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(p.textMuted)
                .padding(.horizontal, 7)
                .padding(.vertical, 1.5)
                .background(p.bgSurface2)
                .clipShape(Capsule())
            Spacer()
            if canToggleAll {
                Button {
                    RokBotHaptics.tick()
                    withAnimation(.easeInOut(duration: 0.2)) {
                        expandedProviderIds = allExpanded ? [] : Set(groupIds)
                    }
                } label: {
                    Text(allExpanded ? L10n.t("收起全部", "Collapse all") : L10n.t("展开全部", "Expand all"))
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(p.textSecondary)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 3)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 4)
        .padding(.top, 2)
    }

    @ViewBuilder
    private func searchAndFilterBar(
        filterProviders: [HostModelProviderInfo],
        favCount: Int,
        palette p: RokBotPalette
    ) -> some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 14))
                .foregroundStyle(p.textMuted)
            TextField(L10n.t("筛选，或输入任意模型 ID...", "Filter, or enter any model ID..."), text: $modelSearch)
                .font(.system(size: 13.5))
                .foregroundStyle(p.textPrimary)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            if !modelSearch.isEmpty {
                Button { modelSearch = "" } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(p.textMuted)
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 13)
        .frame(height: 42)
        .background(p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(p.border, lineWidth: 0.75))

        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 6) {
                let allActive = modelScope == .all
                Button {
                    RokBotHaptics.tick()
                    modelScope = .all
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: "square.grid.2x2").font(.system(size: 12))
                        Text(L10n.t("全部", "All")).font(.system(size: 12, weight: allActive ? .semibold : .medium))
                    }
                    .foregroundStyle(allActive ? p.accentText : p.textSecondary)
                    .padding(.horizontal, 11)
                    .frame(height: 34)
                    .background(allActive ? p.accent : p.bgCard)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .stroke(allActive ? Color.clear : p.border, lineWidth: 0.75)
                    )
                }
                .buttonStyle(.plain)

                let favActive = modelScope == .favorites
                Button {
                    RokBotHaptics.tick()
                    modelScope = .favorites
                } label: {
                    HStack(spacing: 5) {
                        Image(systemName: favActive ? "star.fill" : "star").font(.system(size: 12))
                        Text(favCount > 0 ? "\(L10n.t("收藏", "Favorites")) \(favCount)" : L10n.t("收藏", "Favorites"))
                            .font(.system(size: 12, weight: favActive ? .semibold : .medium))
                    }
                    .foregroundStyle(favActive ? p.accentText : p.textSecondary)
                    .padding(.horizontal, 11)
                    .frame(height: 34)
                    .background(favActive ? p.accent : p.bgCard)
                    .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 10, style: .continuous)
                            .stroke(favActive ? Color.clear : p.border, lineWidth: 0.75)
                    )
                }
                .buttonStyle(.plain)

                if !filterProviders.isEmpty {
                    Rectangle()
                        .fill(p.border)
                        .frame(width: 1, height: 18)
                        .padding(.horizontal, 2)
                }

                ForEach(filterProviders) { pr in
                    let active = modelScope == .provider(pr.id)
                    Button {
                        RokBotHaptics.tick()
                        modelScope = active ? .all : .provider(pr.id)
                    } label: {
                        HStack(spacing: 6) {
                            ModelBrandIcon(
                                brandKey: HostModelPickerCore.resolveModelBrandKey(
                                    name: pr.name,
                                    baseUrl: pr.baseUrl,
                                    extra: pr.oauthProviderId
                                ),
                                fallbackLabel: pr.name,
                                size: 15,
                                framed: false,
                                isProviderFallback: true
                            )
                            Text(pr.name)
                                .font(.system(size: 12, weight: active ? .semibold : .medium))
                                .foregroundStyle(active ? p.textPrimary : p.textSecondary)
                                .lineLimit(1)
                                .frame(maxWidth: 108, alignment: .leading)
                        }
                        .padding(.horizontal, 10)
                        .frame(height: 34)
                        .background(p.bgCard)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: 10, style: .continuous)
                                .stroke(active ? p.accent : p.border, lineWidth: active ? 1.2 : 0.75)
                        )
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    @ViewBuilder
    private func providerAccordionCard(
        group: HostModelPickerGroup,
        provMeta: HostModelProviderInfo?,
        defaultProfileId: String?,
        activeEffort: String,
        canEdit: Bool,
        palette p: RokBotPalette
    ) -> some View {
        let provOAuthId = provMeta?.oauthProviderId ?? ""
        let provBrandKey = HostModelPickerCore.resolveModelBrandKey(
            name: group.providerName,
            baseUrl: group.providerBaseUrl,
            extra: provOAuthId
        )
        let isExpanded = HostModelPickerCore.isProviderGroupExpanded(
            providerId: group.providerId,
            expandedProviderIds: expandedProviderIds,
            scope: modelScope,
            searchQuery: modelSearch
        )
        let lockedOpen = !modelSearch.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || modelScope != .all
        let activeInGroup = group.profiles.first(where: { $0.id == defaultProfileId })
        let sampleProf = group.profiles.first
        let isGroupOAuth = sampleProf?.isOAuth == true
        let hasExpiredInGroup = group.profiles.contains(where: { $0.isOAuthExpiredOrError })

        RokBotCardGroup {
            VStack(spacing: 0) {
                Button {
                    guard !lockedOpen else { return }
                    RokBotHaptics.tick()
                    withAnimation(.easeInOut(duration: 0.22)) {
                        if expandedProviderIds.contains(group.providerId) {
                            expandedProviderIds.remove(group.providerId)
                        } else {
                            expandedProviderIds.insert(group.providerId)
                        }
                    }
                } label: {
                    HStack(spacing: 10) {
                        ModelBrandIcon(
                            brandKey: provBrandKey,
                            fallbackLabel: group.providerName,
                            size: 32,
                            framed: true,
                            isProviderFallback: true
                        )
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(group.providerName)
                                    .font(.system(size: 14.5, weight: .semibold))
                                    .foregroundStyle(p.textPrimary)
                                    .lineLimit(1)
                                Text("\(group.profiles.count)")
                                    .font(.system(size: 10.5, weight: .medium))
                                    .foregroundStyle(p.textMuted)
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 1)
                                    .background(p.bgSurface2)
                                    .clipShape(Capsule())
                            }
                            HStack(spacing: 6) {
                                Text(L10n.t("\(group.profiles.count) 个模型", "\(group.profiles.count) models"))
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(p.textMuted)
                                if let activeInGroup {
                                    let activeDisp = HostModelPickerCore.displayModelName(
                                        profileName: activeInGroup.name,
                                        model: activeInGroup.model,
                                        providerName: group.providerName
                                    )
                                    HStack(spacing: 4) {
                                        Circle()
                                            .fill(p.success)
                                            .frame(width: 5, height: 5)
                                        Text(L10n.t("当前: \(activeDisp)", "Active: \(activeDisp)"))
                                            .font(.system(size: 11, weight: .medium))
                                            .foregroundStyle(p.success)
                                            .lineLimit(1)
                                    }
                                }
                            }
                        }
                        Spacer(minLength: 4)
                        if isGroupOAuth || hasExpiredInGroup, let sampleProf {
                            Text(hasExpiredInGroup ? L10n.t("已过期", "Expired") : sampleProf.oauthDisplayBadge)
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(hasExpiredInGroup ? Color.orange : p.success)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background((hasExpiredInGroup ? Color.orange : p.success).opacity(0.14))
                                .clipShape(Capsule())
                                .lineLimit(1)
                        }
                        if !lockedOpen {
                            Image(systemName: "chevron.down")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(p.textMuted)
                                .rotationEffect(.degrees(isExpanded ? 180 : 0))
                        }
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if isExpanded {
                    ForEach(group.profiles) { prof in
                        RokBotDivider()
                        providerModelRow(
                            prof: prof,
                            group: group,
                            provOAuthId: provOAuthId,
                            isSelected: defaultProfileId == prof.id,
                            activeEffort: activeEffort,
                            canEdit: canEdit,
                            palette: p
                        )
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func providerModelRow(
        prof: ModelSummaryProfile,
        group: HostModelPickerGroup,
        provOAuthId: String,
        isSelected: Bool,
        activeEffort: String,
        canEdit: Bool,
        palette p: RokBotPalette
    ) -> some View {
        let disp = HostModelPickerCore.displayModelName(profileName: prof.name, model: prof.model, providerName: group.providerName)
        let ctxLabel = HostModelPickerCore.formatShortContext(prof.contextWindowTokens)
        let fk = HostModelPickerCore.favoriteKey(providerId: group.providerId, model: prof.model)
        let isFav = favoriteModels.contains(fk)
        let itemBrandKey = HostModelPickerCore.resolveProfileBrandKey(
            model: prof.model,
            profileName: prof.name,
            providerName: group.providerName,
            providerBaseUrl: group.providerBaseUrl,
            oauthProviderId: provOAuthId
        )
        let activeRowBg = scheme == .dark ? Color(rokHex: "#818CF8").opacity(0.14) : Color(rokHex: "#4F46E5").opacity(0.06)
        let activeBarColor = scheme == .dark ? Color(rokHex: "#818CF8") : Color(rokHex: "#4F46E5")

        ZStack(alignment: .leading) {
            if isSelected {
                RoundedRectangle(cornerRadius: 2, style: .continuous)
                    .fill(activeBarColor)
                    .frame(width: 3, height: 32)
            }
            HStack(spacing: 10) {
                Button {
                    guard canEdit, !isSwitchingRoute else { return }
                    RokBotHaptics.tick()
                    let nextEffort = isSelected ? activeEffort : "default"
                    switchDefaultRoute(profileId: prof.id, effort: nextEffort)
                } label: {
                    HStack(spacing: 10) {
                        ModelBrandIcon(
                            brandKey: itemBrandKey,
                            fallbackLabel: disp,
                            size: 30,
                            framed: true
                        )
                        VStack(alignment: .leading, spacing: 2) {
                            HStack(spacing: 6) {
                                Text(disp)
                                    .font(.system(size: 14, weight: isSelected ? .semibold : .medium))
                                    .foregroundStyle(p.textPrimary)
                                    .lineLimit(1)
                                if isSelected {
                                    Text(L10n.t("默认", "Default"))
                                        .font(.system(size: 10, weight: .semibold))
                                        .foregroundStyle(p.success)
                                        .padding(.horizontal, 6)
                                        .padding(.vertical, 1.5)
                                        .background(p.success.opacity(0.14))
                                        .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                }
                                if let ctxLabel, !ctxLabel.isEmpty {
                                    Text(ctxLabel)
                                        .font(.system(size: 10, weight: .medium))
                                        .foregroundStyle(p.textSecondary)
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1.5)
                                        .background(p.bgSurface2)
                                        .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                }
                                if prof.isOAuth {
                                    Text(prof.oauthDisplayBadge)
                                        .font(.system(size: 10, weight: .medium))
                                        .foregroundStyle(prof.isOAuthExpiredOrError ? Color.orange : p.success)
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 1.5)
                                        .background((prof.isOAuthExpiredOrError ? Color.orange : p.success).opacity(0.14))
                                        .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                        .lineLimit(1)
                                }
                            }
                            Text(prof.model)
                                .font(.system(size: 11.5, design: .monospaced))
                                .foregroundStyle(p.textMuted)
                                .lineLimit(1)
                        }
                        Spacer(minLength: 4)
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!canEdit || isSwitchingRoute)

                if canEdit && prof.isOAuthExpiredOrError {
                    refreshOAuthButton(for: prof, palette: p)
                }
                Button {
                    RokBotHaptics.tick()
                    favoriteModels = HostModelPickerCore.toggleFavorite(fk)
                } label: {
                    Image(systemName: isFav ? "star.fill" : "star")
                        .font(.system(size: 14))
                        .foregroundStyle(isFav ? Color(rokHex: "#F59E0B") : p.textMuted.opacity(0.5))
                        .frame(width: 32, height: 32)
                }
                .buttonStyle(.plain)
            }
            .padding(.leading, 14)
            .padding(.trailing, 8)
            .padding(.vertical, 10)
        }
        .background(isSelected ? activeRowBg : Color.clear)
    }

    @ViewBuilder
    private func scenarioRoutesCard(summary: ModelSummaryResponse, palette p: RokBotPalette) -> some View {
        let customScenarioCount = scenarioList.filter { !(vm.scenarioRoutes[$0.key]?.profileId ?? "").isEmpty }.count
        RokBotCardGroup {
            VStack(spacing: 0) {
                Button {
                    RokBotHaptics.tick()
                    withAnimation(.easeInOut(duration: 0.2)) { scenariosExpanded.toggle() }
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "slider.horizontal.3")
                            .font(.system(size: 14.5, weight: .semibold))
                            .foregroundStyle(p.textSecondary)
                        Text(L10n.t("场景专属路由", "Scenario Routes"))
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                        Spacer()
                        Text(customScenarioCount > 0
                             ? L10n.t("\(customScenarioCount) 项自定义", "\(customScenarioCount) custom")
                             : L10n.t("全部沿用默认", "All default"))
                            .font(.system(size: 11))
                            .foregroundStyle(p.textMuted)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(p.bgSurface2)
                            .clipShape(Capsule())
                        Image(systemName: scenariosExpanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(p.textMuted)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 13)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if scenariosExpanded {
                    ForEach(scenarioList, id: \.key) { sc in
                        RokBotDivider()
                        let curPid = vm.scenarioRoutes[sc.key]?.profileId
                        let curProf = summary.profile(for: curPid)
                        Button {
                            RokBotHaptics.tick()
                            activeScenario = sc
                        } label: {
                            HStack {
                                Text(L10n.t(sc.zh, sc.en))
                                    .font(.system(size: 14))
                                    .foregroundStyle(p.textPrimary)
                                Spacer()
                                Text(curProf?.name ?? (sc.key == "voiceCall" ? L10n.t("跟随 Bot 模型", "Follow Bot model") : L10n.t("沿用默认路由", "Follow default route")))
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(p.textMuted)
                                    .lineLimit(1)
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(p.textMuted)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 11)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    @ViewBuilder
    private func perBotModelsCard(
        summary: ModelSummaryResponse,
        bots: [AgentSummary],
        palette p: RokBotPalette
    ) -> some View {
        let overrideCount = bots.filter {
            !(summary.botRoutes[$0.id]?.profileId ?? "").isEmpty ||
            !(summary.botVoiceRoutes[$0.id]?.profileId ?? "").isEmpty
        }.count
        let globalVoicePid = summary.voiceCallRoute?.profileId ?? vm.scenarioRoutes["voiceCall"]?.profileId
        let hasGlobalVoice = !(globalVoicePid ?? "").isEmpty
        RokBotCardGroup {
            VStack(spacing: 0) {
                Button {
                    RokBotHaptics.tick()
                    withAnimation(.easeInOut(duration: 0.2)) { botModelsExpanded.toggle() }
                } label: {
                    HStack(spacing: 10) {
                        Image(systemName: "cpu")
                            .font(.system(size: 14.5, weight: .semibold))
                            .foregroundStyle(p.textSecondary)
                        Text(L10n.t("Bot 专属模型", "Per-Bot Models"))
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                        Spacer()
                        Text(overrideCount > 0
                             ? L10n.t("\(overrideCount) 个专属", "\(overrideCount) custom")
                             : L10n.t("全部跟随默认", "All default"))
                            .font(.system(size: 11))
                            .foregroundStyle(p.textMuted)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 3)
                            .background(p.bgSurface2)
                            .clipShape(Capsule())
                        Image(systemName: botModelsExpanded ? "chevron.up" : "chevron.down")
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(p.textMuted)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 13)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                if botModelsExpanded {
                    ForEach(bots) { bot in
                        RokBotDivider()
                        let route = summary.botRoutes[bot.id]
                        let prof = summary.profile(for: route?.profileId)
                        Button {
                            RokBotHaptics.tick()
                            activeBotPicker = bot
                        } label: {
                            HStack(spacing: 10) {
                                AgentAvatarView(agent: bot, size: 28, globalStyle: session.globalAvatarStyle, http: session.http)
                                Text(bot.name)
                                    .font(.system(size: 14))
                                    .foregroundStyle(p.textPrimary)
                                    .lineLimit(1)
                                Spacer()
                                Text(prof?.name ?? L10n.t("沿用默认路由", "Follow default route"))
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(p.textMuted)
                                    .lineLimit(1)
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(p.textMuted)
                            }
                                .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                        }
                        .buttonStyle(.plain)

                        let voiceRoute = summary.botVoiceRoutes[bot.id]
                        let voiceProf = summary.profile(for: voiceRoute?.profileId)
                        Button {
                            RokBotHaptics.tick()
                            activeBotVoicePicker = bot
                        } label: {
                            HStack(spacing: 8) {
                                Image(systemName: "phone.fill")
                                    .font(.system(size: 11.5))
                                    .foregroundStyle(p.textMuted)
                                Text(L10n.t("语音通话模型", "Voice call model"))
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(p.textSecondary)
                                Spacer()
                                Text(voiceProf?.name ?? (hasGlobalVoice ? L10n.t("跟随全局通话模型", "Follow global voice model") : L10n.t("跟随 Bot 模型", "Follow Bot model")))
                                    .font(.system(size: 12))
                                    .foregroundStyle(voiceProf != nil ? p.textPrimary : p.textMuted)
                                    .lineLimit(1)
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 10, weight: .semibold))
                                    .foregroundStyle(p.textMuted)
                            }
                            .padding(.leading, 52)
                            .padding(.trailing, 14)
                            .padding(.top, 2)
                            .padding(.bottom, 10)
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    private func switchDefaultRoute(profileId: String, effort: String) {
        guard !isSwitchingRoute else { return }
        isSwitchingRoute = true
        error = nil
        statusBanner = nil
        Task {
            defer { isSwitchingRoute = false }
            do {
                _ = try await vm.setDefaultModelRoute(profileId: profileId, effort: effort)
                statusBanner = L10n.t("已更新默认模型路由", "Default model route updated")
                RokBotHaptics.confirm()
            } catch {
                RokBotHaptics.reject()
                self.error = error.localizedDescription
            }
        }
    }

    @ViewBuilder
    private func refreshOAuthButton(for prof: ModelSummaryProfile, palette p: RokBotPalette) -> some View {
        let isRefreshing = vm.refreshingOAuthProfileIds.contains(prof.id)
        Button {
            RokBotHaptics.tick()
            triggerOAuthRefresh(for: prof)
        } label: {
            HStack(spacing: 4) {
                if isRefreshing {
                    ProgressView()
                        .controlSize(.mini)
                } else {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 10.5, weight: .semibold))
                }
                Text(L10n.t("刷新", "Refresh"))
                    .font(.system(size: 11, weight: .semibold))
            }
            .foregroundStyle(p.textPrimary)
            .padding(.horizontal, 8)
            .padding(.vertical, 4)
            .background(p.bgSurface2)
            .clipShape(Capsule())
        }
        .buttonStyle(.plain)
        .disabled(isRefreshing || isSwitchingRoute)
    }

    private func triggerOAuthRefresh(for prof: ModelSummaryProfile) {
        guard !vm.refreshingOAuthProfileIds.contains(prof.id) else { return }
        error = nil
        statusBanner = nil
        Task {
            do {
                _ = try await vm.refreshModelOAuth(profileId: prof.id, providerId: prof.providerId)
                statusBanner = L10n.t("OAuth 凭证已刷新 · \(prof.name)", "OAuth refreshed · \(prof.name)")
                RokBotHaptics.confirm()
            } catch {
                RokBotHaptics.reject()
                self.error = error.localizedDescription
            }
        }
    }

    private func load() async {
        isLoading = true
        error = nil
        defer { isLoading = false }
        do {
            try await vm.loadModels()
        } catch {
            self.error = error.localizedDescription
        }
    }
}

private struct ComputersSettingsView: View {
    @Bindable var vm: SettingsViewModel
    let session: AppSessionViewModel
    @State private var computerControlEnabled = true
    @State private var busyId: String?
    @State private var permBusyId: String?
    @State private var screenshotsById: [String: UIImage] = [:]
    @State private var previewImage: UIImage?

    private func permissionLabel(_ mode: String) -> String {
        switch mode {
        case "always": return L10n.t("始终允许", "Always")
        case "never": return L10n.t("从不允许", "Never")
        default: return L10n.t("每次询问", "Ask")
        }
    }

    private func decodeScreenshot(from res: JSONValue) -> UIImage? {
        let nested = res["data"]
        let b64Raw = res["screenshotBase64"]?.string ?? nested?["screenshotBase64"]?.string
        if let b64 = b64Raw, let data = Data(base64Encoded: b64, options: .ignoreUnknownCharacters) {
            return UIImage(data: data)
        }
        let dataUrl = res["dataUrl"]?.string ?? nested?["dataUrl"]?.string
        if let url = dataUrl, let comma = url.firstIndex(of: ",") {
            let payload = String(url[url.index(after: comma)...])
            if let data = Data(base64Encoded: payload, options: .ignoreUnknownCharacters) {
                return UIImage(data: data)
            }
        }
        return nil
    }

    var body: some View {
        List {
            Section {
                Toggle(isOn: Binding(
                    get: { computerControlEnabled },
                    set: { next in
                        computerControlEnabled = next
                        Task {
                            do {
                                _ = try await session.http.setComputerControlEnabled(next)
                                session.showToast(next ? L10n.t("原生电脑控制已开启", "Computer control enabled") : L10n.t("原生电脑控制已暂停", "Computer control paused"))
                            } catch {
                                computerControlEnabled = !next
                                session.showToast(error.localizedDescription)
                            }
                        }
                    }
                )) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(L10n.t("原生电脑控制 (Native CUA v2)", "Native Computer Control (CUA v2)"))
                            .font(.headline)
                        Text(L10n.t("已内化为核心能力，不再作为插件存在", "Built-in core capability"))
                            .font(.caption)
                            .foregroundStyle(.secondary)
                    }
                }
            } header: {
                Text(L10n.t("全局开关", "Global Control"))
            }

            Section {
                if vm.computers.isEmpty {
                    ContentUnavailableView(L10n.t("暂无可用电脑", "No computers"), systemImage: "desktopcomputer")
                } else {
                    ForEach(Array(vm.computers.enumerated()), id: \.offset) { _, comp in
                        let id = comp["id"]?.text ?? ""
                        let label = comp["label"]?.text ?? id
                        let platform = comp["platform"]?.text ?? ""
                        let connected = comp["connected"]?.bool ?? false
                        let cuaReady = comp["cuaReady"]?.bool ?? false
                        let isBoxd = id == "boxd-primary" || id.hasPrefix("boxd")
                        let currentPerm = vm.hostSettings.localToolPermissionByMachineId[id]
                            ?? comp["localToolPermission"]?.text
                            ?? vm.hostSettings.localToolPermission
                        let isAdmin = (session.hostProfile?.user?.role ?? "").lowercased() == "admin"
                        let canEditPerm = isAdmin || (!isBoxd && id != "local-virtual" && id != "host-local")
                        VStack(alignment: .leading, spacing: 8) {
                            HStack {
                                Circle()
                                    .fill(connected ? Color.green : Color.gray)
                                    .frame(width: 8, height: 8)
                                VStack(alignment: .leading, spacing: 2) {
                                    Text(label).font(.headline)
                                    Text("\(platform) · \(cuaReady ? L10n.t("CUA 就绪", "CUA Ready") : L10n.t("仅状态", "Status only"))")
                                        .font(.caption)
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                Menu {
                                    ForEach(["ask", "always", "never"], id: \.self) { mode in
                                        Button {
                                            permBusyId = id
                                            Task {
                                                defer { permBusyId = nil }
                                                do {
                                                    try await vm.setComputerLocalToolPermission(computerId: id, mode: mode)
                                                    session.showToast(L10n.t("\(label) 执行权限已设为「\(permissionLabel(mode))」", "\(label) set to \(permissionLabel(mode))"))
                                                } catch {
                                                    session.showToast(error.localizedDescription)
                                                }
                                            }
                                        } label: {
                                            if mode == currentPerm {
                                                Label(permissionLabel(mode), systemImage: "checkmark")
                                            } else {
                                                Text(permissionLabel(mode))
                                            }
                                        }
                                    }
                                } label: {
                                    HStack(spacing: 4) {
                                        Text(permissionLabel(currentPerm))
                                        Image(systemName: "chevron.down").font(.system(size: 10, weight: .semibold))
                                    }
                                    .font(.caption.weight(.medium))
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 5)
                                    .background(Color.secondary.opacity(0.14))
                                    .clipShape(Capsule())
                                }
                                .disabled(!canEditPerm || permBusyId == id)
                            }
                            if connected && !isBoxd {
                                HStack(spacing: 8) {
                                    Button {
                                        busyId = id
                                        Task {
                                            defer { busyId = nil }
                                            do {
                                                let res = try await session.http.triggerCuaAction(
                                                    computerId: id,
                                                    action: [
                                                        "action": .string("computer_observe"),
                                                        "format": .string("jpeg"),
                                                        "quality": .number(80),
                                                    ]
                                                )
                                                if res["ok"]?.bool == false {
                                                    session.showToast(res["error"]?.text ?? L10n.t("截屏失败", "Screenshot failed"))
                                                    return
                                                }
                                                if let img = decodeScreenshot(from: res) {
                                                    screenshotsById[id] = img
                                                    session.showToast(L10n.t("已获取屏幕截图", "Screenshot captured"))
                                                } else {
                                                    session.showToast(L10n.t("未返回屏幕截图", "No screenshot returned"))
                                                }
                                            } catch {
                                                session.showToast(error.localizedDescription)
                                            }
                                        }
                                    } label: {
                                        Label(L10n.t("截屏", "Screenshot"), systemImage: "camera")
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                    .disabled(busyId == id)

                                    Button(L10n.t("急停", "Stop"), role: .destructive) {
                                        busyId = id
                                        Task {
                                            defer { busyId = nil }
                                            do {
                                                _ = try await session.http.emergencyStopComputer(computerId: id, reason: "ios")
                                                session.showToast(L10n.t("已发送急停指令", "Emergency stop sent"))
                                                await vm.loadComputers()
                                            } catch {
                                                session.showToast(error.localizedDescription)
                                            }
                                        }
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                    .disabled(busyId == id)
                                }
                            }
                            if let img = screenshotsById[id] {
                                VStack(alignment: .trailing, spacing: 4) {
                                    HStack {
                                        Text(L10n.t("屏幕截图", "Screenshot"))
                                            .font(.caption.weight(.semibold))
                                            .foregroundStyle(.secondary)
                                        Spacer()
                                        Button {
                                            screenshotsById.removeValue(forKey: id)
                                        } label: {
                                            Image(systemName: "xmark.circle.fill")
                                                .foregroundStyle(.secondary)
                                        }
                                        .buttonStyle(.plain)
                                    }
                                    Button {
                                        previewImage = img
                                    } label: {
                                        Image(uiImage: img)
                                            .resizable()
                                            .scaledToFit()
                                            .frame(maxHeight: 200)
                                            .frame(maxWidth: .infinity)
                                            .clipShape(RoundedRectangle(cornerRadius: 10))
                                    }
                                    .buttonStyle(.plain)
                                }
                                .padding(.top, 2)
                            }
                        }
                        .padding(.vertical, 4)
                    }
                }
            } header: {
                Text(L10n.t("设备节点", "Desktop Nodes"))
            }
        }
        .navigationTitle(L10n.t("电脑与桌面控制", "Computers & Control"))
        .sheet(isPresented: Binding(get: { previewImage != nil }, set: { if !$0 { previewImage = nil } })) {
            if let img = previewImage {
                NavigationStack {
                    ScrollView([.horizontal, .vertical]) {
                        Image(uiImage: img)
                            .resizable()
                            .scaledToFit()
                            .frame(maxWidth: .infinity)
                            .padding()
                    }
                    .navigationTitle(L10n.t("屏幕截图", "Screenshot"))
                    .navigationBarTitleDisplayMode(.inline)
                    .toolbar {
                        ToolbarItem(placement: .confirmationAction) {
                            Button(L10n.t("关闭", "Close")) { previewImage = nil }
                        }
                    }
                }
            }
        }
        .task {
            await vm.loadComputers()
            if let resp = try? await session.http.getComputers() {
                computerControlEnabled = resp["computerControlEnabled"]?.bool ?? resp["cuaPluginEnabled"]?.bool ?? true
            }
        }
    }
}

private struct GlobalContextSettingsView: View {
    @Bindable var vm: SettingsViewModel
    let session: AppSessionViewModel
    @State private var inspectingAgent: (id: String, name: String)?

    var body: some View {
        List(Array(vm.contextOverview.enumerated()), id: \.offset) { _, item in
            let aid = item["agentId"]?.text ?? ""
            let name = session.home.agent(for: aid)?.name ?? aid
            let used = max(0, item["usedTokens"]?.int ?? 0)
            let win = max(0, item["contextWindowTokens"]?.int ?? 0)
            let ratio: Double = win > 0 ? min(1.0, max(0.0, Double(used) / Double(win))) : 0
            let aggObj = item["aggregate"]?.object
            let wCount = aggObj?["workerCount"]?.int ?? (item["workers"]?.array?.count ?? 0)
            let maxWPct = aggObj?["maxWorkerUsagePercent"]?.double ?? 0
            let overallRatio = max(ratio, min(1.0, max(0.0, maxWPct / 100.0)))
            Button {
                RokBotHaptics.lightClick()
                inspectingAgent = (aid, name)
            } label: {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text(name).font(.headline).foregroundStyle(.primary)
                        Spacer()
                        Text(win > 0
                             ? "\(ContextWindowFormatting.formatTokens(Int64(used))) / \(ContextWindowFormatting.formatTokens(Int64(win))) (\(Int((ratio * 100).rounded()))%)"
                             : "\(ContextWindowFormatting.formatTokens(Int64(used))) tok")
                            .font(.caption.monospacedDigit())
                            .foregroundStyle(.secondary)
                    }
                    if wCount > 0 {
                        Text(L10n.t("+\(wCount) 子线程 · 最高 \(Int(maxWPct.rounded()))%", "+\(wCount) workers · max \(Int(maxWPct.rounded()))%"))
                            .font(.caption2.monospacedDigit())
                            .foregroundStyle(overallRatio >= 0.9 ? Color.red : (overallRatio >= 0.75 ? Color.orange : Color.secondary))
                    }
                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            Capsule().fill(Color.secondary.opacity(0.18)).frame(height: 5)
                            if ratio > 0 {
                                Capsule().fill(overallRatio >= 0.9 ? Color.red : (overallRatio >= 0.75 ? Color.orange : Color.primary))
                                    .frame(width: max(4, geo.size.width * ratio), height: 5)
                            }
                        }
                    }
                    .frame(height: 5)
                }
                .padding(.vertical, 4)
            }
            .buttonStyle(.plain)
        }
        .navigationTitle(L10n.t("上下文", "Context"))
        .sheet(isPresented: Binding(get: { inspectingAgent != nil }, set: { if !$0 { inspectingAgent = nil } })) {
            if let target = inspectingAgent {
                ContextInspectorView(agentId: target.id, agentName: target.name, session: session)
            }
        }
        .task { await vm.loadContextOverview() }
    }
}

private struct GlobalLibrarySettingsView: View {
    let session: AppSessionViewModel
    @Environment(\.colorScheme) private var scheme
    @State private var selectedAgentId: String = ""
    @State private var files: [JSONValue] = []
    @State private var isLoading = false
    @State private var isUploading = false
    @State private var showImporter = false
    @State private var showPhotosPicker = false
    @State private var pickedPhoto: PhotosPickerItem? = nil
    @State private var fullscreenPreview: LibraryPreviewItem? = nil
    @State private var sheetPreview: LibraryPreviewItem? = nil
    @State private var pendingDeleteName: String? = nil

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        List {
            if !session.home.agents.isEmpty {
                RokBotDropdownSelect(
                    title: "Bot",
                    selection: $selectedAgentId,
                    options: session.home.agents.map { RokBotDropdownOption(value: $0.id, label: $0.name) }
                )
                .onChange(of: selectedAgentId) { _, next in
                    Task { await reloadFiles(for: next) }
                }
            }

            if isLoading && files.isEmpty {
                HStack {
                    Spacer()
                    ProgressView()
                    Spacer()
                }
            } else if files.isEmpty {
                ContentUnavailableView(
                    L10n.t("资料库为空", "Library empty"),
                    systemImage: "folder",
                    description: Text(L10n.t("点击右上角 + 上传文件或照片", "Tap + to upload files or photos"))
                )
            } else {
                ForEach(Array(files.enumerated()), id: \.offset) { _, f in
                    let name = f["name"]?.text ?? "file"
                    let bytes = f["sizeBytes"]?.int ?? 0
                    let contentType = f["contentType"]?.text
                    let kind = LibraryFileRouter.previewKind(fileName: name, contentType: contentType)

                    Button {
                        RokBotHaptics.lightClick()
                        let item = LibraryPreviewItem(agentId: selectedAgentId, file: f)
                        switch kind {
                        case .image, .video:
                            fullscreenPreview = item
                        case .audio, .document:
                            sheetPreview = item
                        }
                    } label: {
                        HStack(spacing: 12) {
                            FileKindIcon(filename: name, mimeType: contentType)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(name)
                                    .font(.body)
                                    .foregroundStyle(p.textPrimary)
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                Text(ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file))
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(p.textSecondary)
                            }
                            Spacer()
                            ChevronGlyph()
                        }
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .swipeActions {
                        Button(L10n.t("删除", "Delete"), role: .destructive) {
                            pendingDeleteName = name
                        }
                    }
                }
            }
        }
        .navigationTitle(L10n.t("资料库", "Library"))
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                if isUploading {
                    ProgressView()
                } else {
                    Menu {
                        Button { showImporter = true } label: {
                            Label(L10n.t("选择文件", "Choose File"), systemImage: "doc.badge.plus")
                        }
                        Button { showPhotosPicker = true } label: {
                            Label(L10n.t("从相册上传", "Upload from Photos"), systemImage: "photo.on.rectangle")
                        }
                    } label: {
                        Image(systemName: "plus")
                    }
                    .disabled(selectedAgentId.isEmpty)
                }
            }
        }
        .task {
            if selectedAgentId.isEmpty, let first = session.home.agents.first {
                selectedAgentId = first.id
                await reloadFiles(for: first.id)
            }
        }
        .refreshable {
            await reloadFiles(for: selectedAgentId)
        }
        .photosPicker(isPresented: $showPhotosPicker, selection: $pickedPhoto, matching: .any(of: [.images, .videos]))
        .onChange(of: pickedPhoto) { _, item in
            guard let item else { return }
            pickedPhoto = nil
            Task { await uploadPickedPhoto(item) }
        }
        .fileImporter(isPresented: $showImporter, allowedContentTypes: [.item]) { res in
            if case .success(let url) = res {
                Task { await uploadImportedFile(url) }
            }
        }
        .fullScreenCover(item: $fullscreenPreview) { item in
            LibraryFilePreviewModal(item: item, http: session.http) {
                fullscreenPreview = nil
            }
        }
        .sheet(item: $sheetPreview) { item in
            LibraryFilePreviewModal(item: item, http: session.http) {
                sheetPreview = nil
            }
        }
        .alert(
            L10n.t("删除文件？", "Delete file?"),
            isPresented: Binding(get: { pendingDeleteName != nil }, set: { if !$0 { pendingDeleteName = nil } })
        ) {
            Button(L10n.t("删除", "Delete"), role: .destructive) {
                if let name = pendingDeleteName {
                    pendingDeleteName = nil
                    Task { await deleteFile(name: name) }
                }
            }
            Button(L10n.t("取消", "Cancel"), role: .cancel) { pendingDeleteName = nil }
        } message: {
            if let name = pendingDeleteName {
                Text(L10n.t("确定从资料库永久删除「\(name)」吗？", "Permanently delete \"\(name)\" from Library?"))
            }
        }
    }

    private func reloadFiles(for agentId: String) async {
        guard !agentId.isEmpty else { return }
        isLoading = true
        defer { isLoading = false }
        files = (try? await session.http.listLibraryFiles(agentId: agentId)) ?? []
    }

    private func uploadPickedPhoto(_ item: PhotosPickerItem) async {
        isUploading = true
        defer { isUploading = false }
        do {
            let (name, data) = try await PickedMediaTransferable.loadBoundedLibraryUpload(from: item)
            await uploadData(name: name, data: data)
        } catch {
            RokBotHaptics.reject()
            session.showToast(error.localizedDescription)
        }
    }

    private func uploadImportedFile(_ url: URL) async {
        isUploading = true
        defer { isUploading = false }
        do {
            let (name, data) = try await PickedMediaTransferable.loadBoundedLibraryUpload(fromSecurityScopedURL: url)
            await uploadData(name: name, data: data)
        } catch {
            RokBotHaptics.reject()
            session.showToast(error.localizedDescription)
        }
    }

    private func uploadData(name: String, data: Data) async {
        guard !selectedAgentId.isEmpty else { return }
        let wasUploading = isUploading
        if !wasUploading { isUploading = true }
        defer { if !wasUploading { isUploading = false } }
        do {
            _ = try await session.http.uploadLibraryFile(agentId: selectedAgentId, fileName: name, contentType: nil, data: data)
            RokBotHaptics.confirm()
            session.showToast(L10n.t("已上传 \(name)", "Uploaded \(name)"))
            await reloadFiles(for: selectedAgentId)
        } catch {
            RokBotHaptics.reject()
            session.showToast(error.localizedDescription)
        }
    }

    private func deleteFile(name: String) async {
        guard !selectedAgentId.isEmpty else { return }
        do {
            try await session.http.deleteLibraryFile(agentId: selectedAgentId, name: name)
            files.removeAll { $0["name"]?.text == name }
            RokBotHaptics.confirm()
            session.showToast(L10n.t("已删除 \(name)", "Deleted \(name)"))
        } catch {
            RokBotHaptics.reject()
            session.showToast(error.localizedDescription)
        }
    }
}

private struct PluginsSettingsView: View {
    @Bindable var vm: SettingsViewModel

    var body: some View {
        List {
            ForEach(Array(vm.pluginsByMachine.enumerated()), id: \.offset) { _, machine in
                let mid = machine["machineId"]?.text
                let host = machine["hostname"]?.text ?? "Host"
                let plugins = machine["plugins"]?.array ?? []
                Section(host) {
                    ForEach(Array(plugins.enumerated()), id: \.offset) { _, pl in
                        let pid = pl["id"]?.text ?? ""
                        let enabled = pl["enabled"]?.bool ?? false
                        Toggle(isOn: Binding(get: { enabled }, set: { val in
                            Task { await vm.togglePlugin(machineId: mid, pluginId: pid, enabled: val) }
                        })) {
                            VStack(alignment: .leading) {
                                Text(pl["name"]?.text ?? pid)
                                if let desc = pl["description"]?.text {
                                    Text(desc).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                        .toggleStyle(RokBotMonochromeToggleStyle())
                    }
                }
            }

            if !vm.marketplaceItems.isEmpty {
                Section(L10n.t("插件市场", "Marketplace")) {
                    ForEach(Array(vm.marketplaceItems.enumerated()), id: \.offset) { _, item in
                        let pid = item["id"]?.text ?? ""
                        HStack {
                            VStack(alignment: .leading) {
                                Text(item["name"]?.text ?? pid)
                                if let desc = item["description"]?.text {
                                    Text(desc).font(.caption).foregroundStyle(.secondary)
                                }
                            }
                            Spacer()
                            Button(L10n.t("安装", "Install")) {
                                Task { await vm.installPlugin(pluginId: pid) }
                            }
                            .buttonStyle(.bordered)
                        }
                    }
                }
            }
        }
        .navigationTitle(L10n.t("插件", "Plugins"))
        .task { await vm.loadPlugins() }
    }
}

private struct ProactiveSettingsView: View {
    let session: AppSessionViewModel
    @State private var enabled = false
    @State private var saving = false
    @State private var errorMessage: String? = nil

    var body: some View {
        Form {
            if let errorMessage {
                Text(errorMessage).foregroundStyle(.red).font(.caption)
            }
            Toggle(L10n.t("启用主动互动", "Enable proactive interaction"), isOn: Binding(
                get: { enabled },
                set: { val in
                    let prev = enabled
                    enabled = val
                    saving = true
                    errorMessage = nil
                    Task {
                        defer { saving = false }
                        do {
                            _ = try await session.http.sendJSON("PUT", path: "/local/proactive/settings", body: .object(["enabled": .bool(val)]))
                            RokBotHaptics.confirm()
                        } catch {
                            enabled = prev
                            RokBotHaptics.reject()
                            errorMessage = error.localizedDescription
                        }
                    }
                }
            ))
            .toggleStyle(RokBotMonochromeToggleStyle())
            .disabled(saving)
        }
        .navigationTitle(L10n.t("主动互动", "Proactive"))
        .task {
            if let res = try? await session.http.getJSON("/local/proactive/settings") {
                enabled = res["enabled"]?.bool ?? false
            }
        }
    }
}

private struct MigrateSettingsView: View {
    let session: AppSessionViewModel
    @State private var statusText = ""

    var body: some View {
        List {
            Text(statusText.isEmpty ? L10n.t("在 Host 管理后台生成导入包后，可在此同步记忆。", "Import memory packages from your Host.") : statusText)
                .font(.subheadline)
        }
        .navigationTitle(L10n.t("导入记忆", "Import memory"))
        .task {
            if let res = try? await session.http.getJSON("/local/migrate"),
               let data = try? res.encoded(),
               let s = String(data: data, encoding: .utf8) {
                statusText = s
            }
        }
    }
}

private struct ConnectionSettingsView: View {
    @Bindable var session: AppSessionViewModel
    var onOpenDiagnostics: (() -> Void)? = nil
    let onRevoked: () -> Void
    @State private var showRevokeConfirm = false
    @State private var revokeError: String? = nil
    @State private var revoking = false
    @State private var showChangePassword = false

    var body: some View {
        Form {
            Section(L10n.t("连接状态", "Connection")) {
                LabeledContent("Host", value: session.hostProfile?.gatewayUrl ?? "-")
                LabeledContent(L10n.t("链路", "Route"), value: session.routeMode ?? "direct")
                LabeledContent(L10n.t("实时流", "Stream"), value: session.connectionState.rawValue)
                LabeledContent(L10n.t("设备 ID", "Device ID"), value: session.hostProfile?.deviceId ?? "-")
                if let onOpenDiagnostics {
                    Button {
                        RokBotHaptics.lightClick()
                        onOpenDiagnostics()
                    } label: {
                        Label(L10n.t("运行诊断", "Run Diagnostics"), systemImage: "waveform.path.ecg")
                    }
                }
            }
            Section(L10n.t("账号安全", "Security")) {
                Button(L10n.t("修改密码", "Change Password")) {
                    showChangePassword = true
                }
            }
            Section {
                Button(L10n.t("撤销本设备", "Revoke this device"), role: .destructive) {
                    showRevokeConfirm = true
                }
                .disabled(revoking)
            }
        }
        .navigationTitle(L10n.t("连接与设备", "Connection"))
        .sheet(isPresented: $showChangePassword) {
            ChangePasswordSheet(session: session)
        }
        .alert(L10n.t("撤销本设备？", "Revoke this device?"), isPresented: $showRevokeConfirm) {
            Button(L10n.t("撤销", "Revoke"), role: .destructive) {
                Task { await attemptRevoke() }
            }
            Button(L10n.t("取消", "Cancel"), role: .cancel) {}
        } message: {
            Text(L10n.t("将向 Host 申请立即注销设备令牌，注销后需重新登录。", "Requests the Host to invalidate this device token immediately. You'll need to sign in again."))
        }
        .alert(
            L10n.t("无法通知 Host 撤销设备", "Could not revoke on Host"),
            isPresented: Binding(get: { revokeError != nil }, set: { if !$0 { revokeError = nil } })
        ) {
            Button(L10n.t("重试", "Retry")) {
                revokeError = nil
                Task { await attemptRevoke() }
            }
            Button(L10n.t("仅清除本地", "Clear locally"), role: .destructive) {
                revokeError = nil
                Task {
                    await session.signOut(revokeOnHost: false)
                    onRevoked()
                }
            }
            Button(L10n.t("取消", "Cancel"), role: .cancel) { revokeError = nil }
        } message: {
            Text(revokeError ?? "")
        }
    }

    private func attemptRevoke() async {
        revoking = true
        defer { revoking = false }
        do {
            try await session.http.revokeThisDevice()
            await session.signOut(revokeOnHost: false)
            RokBotHaptics.confirm()
            onRevoked()
        } catch {
            RokBotHaptics.reject()
            revokeError = error.localizedDescription
        }
    }
}

private struct UpdatesSettingsView: View {
    let session: AppSessionViewModel
    @Environment(\.openURL) private var openURL
    @Environment(\.colorScheme) private var colorScheme
    @State private var hostVersion = "-"
    @State private var latestManifest: AppUpdateManifest?
    @State private var isChecking = false
    @State private var statusText: String?

    @State private var hostCfg: HostUpdatesConfigModel?
    @State private var platformStatuses: [String: HostUpdatesPlatformStatusModel] = [:]
    @State private var canEditHostCfg = false
    @State private var upstreamUrlText = RokBotHTTPClient.defaultCloudflareUpdatesBase
    @State private var isSavingCfg = false
    @State private var isSyncing = false
    @State private var isPushing = false
    @State private var adminOverview: AdminUpdatesOverviewModel?
    @State private var isUpdatingHost = false
    @State private var isUpdatingWeb = false
    @State private var updatingComputerId: String? = nil

    private var currentVersion: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.34"
    }
    private var currentBuild: Int {
        Int(Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "34") ?? 34
    }

    private var isTestFlightBuild: Bool {
        Bundle.main.appStoreReceiptURL?.lastPathComponent == "sandboxReceipt"
    }

    var body: some View {
        Form {
            Section(L10n.t("iOS 客户端更新", "iOS App Update")) {
                LabeledContent(L10n.t("当前版本", "Current version"), value: "\(currentVersion) (\(currentBuild))")
                LabeledContent(L10n.t("Host 版本", "Host version"), value: hostVersion)
                if isTestFlightBuild {
                    Text(L10n.t("当前为 TestFlight 公测版，应用更新将通过 TestFlight 自动推送。", "You are running a TestFlight beta build. App updates are delivered via TestFlight."))
                        .font(.footnote)
                        .foregroundStyle(.secondary)
                } else {
                    if let m = latestManifest {
                        LabeledContent(
                            L10n.t("最新版本", "Latest version"),
                            value: "\(m.versionName)\(m.versionCode.map { " (\($0))" } ?? "")"
                        )
                        if let notes = m.localizedReleaseNotes(localeCode: session.effectiveLocaleCode), !notes.isEmpty {
                            let palette = RokBotPalette.forScheme(colorScheme)
                            VStack(alignment: .leading, spacing: 8) {
                                Text(L10n.t("更新内容", "What's New"))
                                    .font(.caption.weight(.semibold))
                                    .foregroundStyle(.secondary)
                                MarkdownRenderer(
                                    text: AppUpdateManifest.normalizeReleaseNotesMarkdown(notes),
                                    textColor: palette.textPrimary,
                                    accentColor: palette.accent,
                                    surfaceColor: palette.bgSurface2,
                                    borderColor: palette.borderSubtle,
                                    compact: true
                                )
                            }
                            .padding(.vertical, 4)
                        }
                        if let url = WebViewURLPolicy.safeAppUpdateTargetURL(
                            provisioned: m.provisioned,
                            itmsServicesUrl: m.itmsServicesUrl,
                            downloadUrl: m.downloadUrl
                        ) {
                            Button {
                                openURL(url)
                            } label: {
                                Label(
                                    m.provisioned
                                        ? L10n.t("OTA 一键安装", "Install OTA")
                                        : L10n.t("前往下载页面 / IPA", "Download IPA"),
                                    systemImage: "arrow.down.circle.fill"
                                )
                            }
                        }
                    }
                    Button {
                        Task { await checkNow() }
                    } label: {
                        HStack {
                            Text(L10n.t("检查更新", "Check for updates"))
                            Spacer()
                            if isChecking { ProgressView() }
                        }
                    }
                    .disabled(isChecking)
                    if let statusText {
                        Text(statusText)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }
            }

            if session.isPaired && canEditHostCfg {
                if let ov = adminOverview {
                    Section(L10n.t("管理员远程更新中心", "Admin Remote Updates")) {
                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(L10n.t("Host 服务端", "Host Server"))
                                Text("v\(ov.host.currentVersion)\(ov.host.latestVersion.map { " → v\($0)" } ?? "")")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            Button(isUpdatingHost ? L10n.t("更新中…", "Updating…") : L10n.t("无感更新 Host", "Update Host")) {
                                Task { await triggerHostUpdate() }
                            }
                            .font(.caption.weight(.semibold))
                            .disabled(isUpdatingHost || !ov.host.updateAvailable || ov.host.latestVersion == nil)
                        }

                        HStack {
                            VStack(alignment: .leading, spacing: 2) {
                                Text("Web UI")
                                Text("v\(ov.web.currentVersion)\(ov.web.latestVersion.map { " → v\($0)" } ?? "")")
                                    .font(.caption.monospacedDigit())
                                    .foregroundStyle(.secondary)
                            }
                            Spacer()
                            Button(isUpdatingWeb ? L10n.t("更新中…", "Updating…") : L10n.t("热更新 Web UI", "Update Web UI")) {
                                Task { await triggerWebUpdate() }
                            }
                            .font(.caption.weight(.semibold))
                            .disabled(isUpdatingWeb || !ov.web.updateAvailable || ov.web.latestVersion == nil)
                        }

                        ForEach(ov.computers) { pc in
                            HStack {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(spacing: 6) {
                                        Circle()
                                            .fill(pc.online ? Color.green : Color.secondary.opacity(0.4))
                                            .frame(width: 7, height: 7)
                                        Text(pc.label)
                                    }
                                    Text("\(pc.platform.uppercased()) · \(pc.appVersion.map { "v\($0)" } ?? "-")\(pc.latestVersion.map { " → v\($0)" } ?? "")\(pc.updateState != "idle" && pc.updateState != "up_to_date" ? " · \(pc.updateState)" : "")")
                                        .font(.caption.monospacedDigit())
                                        .foregroundStyle(.secondary)
                                }
                                Spacer()
                                Button(updatingComputerId == pc.id ? L10n.t("下发中…", "Sending…") : L10n.t("更新并重启", "Update")) {
                                    Task { await triggerComputerUpdate(pc.id, targetVersion: pc.latestVersion) }
                                }
                                .font(.caption.weight(.semibold))
                                .disabled(
                                    updatingComputerId == pc.id
                                        || !pc.updateAvailable
                                        || pc.latestVersion == nil
                                        || ["downloading", "verifying", "installing"].contains(pc.updateState)
                                )
                            }
                        }
                    }
                }

                Section(L10n.t("Host 更新后端配置", "Host Update Backend")) {
                    ForEach(["android", "ios", "mac", "web"], id: \.self) { plat in
                        let st = platformStatuses[plat]
                        let label = plat == "android" ? "Android" : plat == "ios" ? "iOS" : plat == "mac" ? "macOS" : "Web"
                        let val = st?.versionName.map { "v\($0)\((st?.deltaCount ?? 0) > 0 ? " · \(st!.deltaCount)Δ" : "")" } ?? "—"
                        LabeledContent(label, value: val)
                    }

                    if canEditHostCfg, let cfg = hostCfg {
                        Toggle(L10n.t("启用更新服务", "Enable Updates"), isOn: Binding(
                            get: { cfg.enabled },
                            set: { hostCfg?.enabled = $0 }
                        ))
                        TextField(L10n.t("上游 CF 域名", "Upstream URL"), text: $upstreamUrlText)
                            .textInputAutocapitalization(.never)
                            .autocorrectionDisabled()
                            .keyboardType(.URL)
                        RokBotDropdownSelect(
                            title: L10n.t("频道", "Channel"),
                            selection: Binding(
                                get: { cfg.track },
                                set: { hostCfg?.track = $0 }
                            ),
                            options: [
                                RokBotDropdownOption(value: "stable", label: "Stable"),
                                RokBotDropdownOption(value: "beta", label: "Beta"),
                            ]
                        )
                        Toggle(L10n.t("自动检测上游", "Auto-check"), isOn: Binding(
                            get: { cfg.autoCheckEnabled },
                            set: { hostCfg?.autoCheckEnabled = $0 }
                        ))
                        Toggle(L10n.t("发现新版自动推送", "Auto-push"), isOn: Binding(
                            get: { cfg.autoPushEnabled },
                            set: { hostCfg?.autoPushEnabled = $0 }
                        ))
                        Toggle(L10n.t("允许 Host 代理下载", "Proxy Download"), isOn: Binding(
                            get: { cfg.allowProxyDownload },
                            set: { hostCfg?.allowProxyDownload = $0 }
                        ))

                        Button(L10n.t("保存配置（热生效）", "Save Config (Live)")) {
                            Task { await saveConfig() }
                        }
                        .disabled(isSavingCfg)

                        Button(L10n.t("立即检测同步", "Sync Now")) {
                            Task { await syncNow() }
                        }
                        .disabled(isSyncing)

                        Button(L10n.t("推送更新通知给所有账号", "Push Update Alert")) {
                            Task { await pushAlert() }
                        }
                        .disabled(isPushing)
                    } else if let cfg = hostCfg {
                        LabeledContent(L10n.t("上游更新源", "Upstream"), value: cfg.upstreamBaseUrl)
                    }
                }
            }
        }
        .navigationTitle(L10n.t("更新", "Updates"))
        .task(id: session.updatesConfigRevision) {
            await loadInitial()
        }
    }

    private func loadInitial() async {
        if let st = try? await session.http.getHostStatus() {
            hostVersion = st["hostVersion"]?.text ?? "-"
        }
        if let cfgRes = try? await session.http.getUpdatesConfig() {
            canEditHostCfg = cfgRes.canEdit
            hostCfg = cfgRes.config
            platformStatuses = cfgRes.platforms
            upstreamUrlText = cfgRes.config.upstreamBaseUrl
            if cfgRes.canEdit {
                adminOverview = try? await session.http.getUpdatesOverview()
            }
        }
        latestManifest = session.availableAppUpdate
    }

    private func triggerHostUpdate() async {
        isUpdatingHost = true
        defer { isUpdatingHost = false }
        do {
            let res = try await session.http.applyHostUpdate()
            let v = res["version"]?.text ?? ""
            session.showToast(L10n.t("Host 已无感更新至 v\(v)，正在重启…", "Host updated to v\(v), restarting…"))
            adminOverview = try? await session.http.getUpdatesOverview()
        } catch {
            session.showToast(error.localizedDescription)
        }
    }

    private func triggerWebUpdate() async {
        isUpdatingWeb = true
        defer { isUpdatingWeb = false }
        do {
            let res = try await session.http.applyWebUpdate()
            let v = res["version"]?.text ?? ""
            session.showToast(L10n.t("Web UI 已热更新至 v\(v)", "Web UI updated to v\(v)"))
            adminOverview = try? await session.http.getUpdatesOverview()
        } catch {
            session.showToast(error.localizedDescription)
        }
    }

    private func triggerComputerUpdate(_ computerId: String, targetVersion: String?) async {
        updatingComputerId = computerId
        defer { updatingComputerId = nil }
        do {
            _ = try await session.http.applyComputerUpdate(computerId: computerId, targetVersion: targetVersion)
            session.showToast(L10n.t("已下发更新并自动重启指令", "Update & restart command sent"))
            adminOverview = try? await session.http.getUpdatesOverview()
        } catch {
            session.showToast(error.localizedDescription)
        }
    }

    private func checkNow() async {
        isChecking = true
        defer { isChecking = false }
        await session.checkAppUpdates(force: true)
        latestManifest = try? await session.http.getUpdatesManifest(platform: "ios", refresh: true)
        if let m = latestManifest, m.isNewerThan(currentVersion: currentVersion, currentBuild: currentBuild) {
            statusText = L10n.t("发现新版本 v\(m.versionName)", "Update available: v\(m.versionName)")
        } else {
            statusText = L10n.t("当前已是最新版本", "You're up to date")
        }
    }

    private func saveConfig() async {
        guard let cfg = hostCfg else { return }
        isSavingCfg = true
        defer { isSavingCfg = false }
        do {
            let res = try await session.http.updateUpdatesConfig([
                "enabled": .bool(cfg.enabled),
                "upstreamBaseUrl": .string(upstreamUrlText.trimmingCharacters(in: .whitespacesAndNewlines)),
                "track": .string(cfg.track),
                "autoCheckEnabled": .bool(cfg.autoCheckEnabled),
                "autoPushEnabled": .bool(cfg.autoPushEnabled),
                "allowProxyDownload": .bool(cfg.allowProxyDownload),
            ])
            hostCfg = res.config
            platformStatuses = res.platforms
            upstreamUrlText = res.config.upstreamBaseUrl
            session.showToast(L10n.t("更新配置已保存并热生效", "Update config saved live"))
        } catch {
            session.showToast(error.localizedDescription)
        }
    }

    private func syncNow() async {
        isSyncing = true
        defer { isSyncing = false }
        do {
            _ = try await session.http.syncUpdates(notify: false)
            if let res = try? await session.http.getUpdatesConfig() {
                platformStatuses = res.platforms
            }
            session.showToast(L10n.t("已同步最新更新清单", "Manifests synced"))
        } catch {
            session.showToast(error.localizedDescription)
        }
    }

    private func pushAlert() async {
        isPushing = true
        defer { isPushing = false }
        do {
            _ = try await session.http.notifyUpdates(platform: "all", force: true, locale: session.effectiveLocaleCode)
            session.showToast(L10n.t("已推送更新通知", "Update alert pushed"))
        } catch {
            session.showToast(error.localizedDescription)
        }
    }
}

struct AboutSettingsView: View {
    let session: AppSessionViewModel
    var onReplayOnboarding: (() -> Void)? = nil

    var body: some View {
        Form {
            Section {
                LabeledContent(L10n.t("应用", "App"), value: "RokBot (iOS)")
                LabeledContent("Bundle ID", value: "dev.rokbot.app")
                LabeledContent(L10n.t("版本", "Version"), value: Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.0")
                LabeledContent(L10n.t("架构", "Architecture"), value: "Native Swift 6 + SwiftUI")
            }

            if session.isPaired {
                Section {
                    Button {
                        RokBotHaptics.lightClick()
                        onReplayOnboarding?()
                        session.replayOnboarding()
                    } label: {
                        Label(L10n.t("重新查看新手引导", "Replay Onboarding Tour"), systemImage: "sparkles.rectangle.stack")
                    }
                }
            }
        }
        .navigationTitle(L10n.t("关于", "About"))
    }
}

// MARK: - DiagnosticsSettingsView (4-Category Network Diagnostics & Speedtest)

private struct DiagnosticsSettingsView: View {
    @Bindable var session: AppSessionViewModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var report: NetworkDiagnosticsReport? = nil
    @State private var diagRunning = false
    @State private var speedtest: SpeedtestReport? = nil
    @State private var speedRunning = false

    private var appVersion: String {
        Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.1.0"
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        VStack(spacing: 0) {
            HStack(spacing: 12) {
                CircleIconButton(systemName: "chevron.left", accessibilityLabel: L10n.t("返回", "Back")) {
                    dismiss()
                }
                Text(L10n.t("运行诊断", "Run Diagnostics"))
                    .font(.system(size: RokBotType.headerTitleSize, weight: RokBotType.headerTitleWeight))
                    .foregroundStyle(p.textPrimary)
                Spacer()
            }
            .padding(.horizontal, RokBotPad.headerHorizontal)
            .padding(.vertical, RokBotPad.headerVertical)

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    // 1. Overview card
                    RokBotCardGroup {
                        diagKvRow("Host", value: session.hostProfile?.gatewayUrl ?? "—", monospace: false, palette: p)
                        RokBotDivider()
                        diagKvRow(L10n.t("连接路由", "Route"), value: report?.route ?? session.routeMode ?? "direct", palette: p)
                        RokBotDivider()
                        diagKvRow(L10n.t("实时事件流", "SSE Stream"), value: session.connectionState.rawValue, palette: p)
                        RokBotDivider()
                        diagKvRow(L10n.t("设备 ID", "Device ID"), value: session.hostProfile?.deviceId ?? "—", palette: p)
                        RokBotDivider()
                        diagKvRow(
                            L10n.t("客户端 / Host 版本", "App / Host"),
                            value: "v\(appVersion) / \(report?.hostVersion ?? "—")",
                            palette: p
                        )
                    }

                    // 2. Actions
                    HStack(spacing: 10) {
                        Button {
                            RokBotHaptics.lightClick()
                            Task { await runDiagnostics() }
                        } label: {
                            HStack(spacing: 6) {
                                if diagRunning {
                                    ProgressView().scaleEffect(0.75).tint(p.accentText)
                                } else {
                                    Image(systemName: "bolt.fill").font(.system(size: 13))
                                }
                                Text(diagRunning ? L10n.t("诊断中…", "Running…") : L10n.t("四维网络诊断", "Run Diagnostics"))
                                    .font(.system(size: 13.5, weight: .semibold))
                            }
                            .foregroundStyle(p.accentText)
                            .frame(maxWidth: .infinity)
                            .frame(height: 42)
                            .background(diagRunning ? p.accent.opacity(0.6) : p.accent)
                            .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(diagRunning)

                        Button {
                            RokBotHaptics.lightClick()
                            Task { await runSpeedtest() }
                        } label: {
                            HStack(spacing: 6) {
                                if speedRunning {
                                    ProgressView().scaleEffect(0.75).tint(p.textPrimary)
                                } else {
                                    Image(systemName: "speedometer").font(.system(size: 13))
                                }
                                Text(speedRunning ? L10n.t("测速中…", "Testing…") : L10n.t("延迟与测速", "Speedtest"))
                                    .font(.system(size: 13.5, weight: .semibold))
                            }
                            .foregroundStyle(p.textPrimary)
                            .frame(maxWidth: .infinity)
                            .frame(height: 42)
                            .background(p.bgCard)
                            .clipShape(Capsule())
                            .overlay(Capsule().stroke(p.border, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                        .disabled(speedRunning)
                    }

                    if report != nil {
                        Button {
                            copyReport()
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "doc.on.doc").font(.system(size: 13))
                                Text(L10n.t("复制诊断报告（已脱敏）", "Copy Redacted Report"))
                                    .font(.system(size: 13.5, weight: .semibold))
                            }
                            .foregroundStyle(p.textPrimary)
                            .frame(maxWidth: .infinity)
                            .frame(height: 40)
                            .background(p.bgCard)
                            .clipShape(Capsule())
                            .overlay(Capsule().stroke(p.border, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                    }

                    // 3. Recovery hint when API probe fails
                    if let rep = report, !rep.api.ok {
                        VStack(alignment: .leading, spacing: 8) {
                            HStack(spacing: 8) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .foregroundStyle(p.danger)
                                Text(L10n.t("连接排查建议", "Troubleshooting Hint"))
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(p.textPrimary)
                            }
                            Text(hintText(for: rep))
                                .font(.system(size: 12.5))
                                .foregroundStyle(p.textSecondary)
                            Button {
                                RokBotHaptics.lightClick()
                                session.reconnectNow()
                            } label: {
                                Text(session.isManualReconnecting ? L10n.t("重连中…", "Retrying…") : L10n.t("重试连接", "Retry"))
                                    .font(.system(size: 13, weight: .bold))
                                    .foregroundStyle(p.danger)
                            }
                            .buttonStyle(.plain)
                            .disabled(session.isManualReconnecting)
                        }
                        .padding(14)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(p.danger.opacity(scheme == .dark ? 0.16 : 0.08))
                        .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(p.danger.opacity(0.32), lineWidth: 1))
                    }

                    // 4. 4-Category Diagnostic Report
                    if let rep = report {
                        Text(L10n.t("四维网络诊断结果", "4-Category Diagnostics"))
                            .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
                            .foregroundStyle(p.textSecondary)
                            .padding(.leading, 6)

                        VStack(spacing: 8) {
                            diagCategoryCard("API", result: rep.api, palette: p)
                            diagCategoryCard("SSE", result: rep.sse, palette: p)
                            diagCategoryCard("Voice WS", result: rep.voiceWs, palette: p)
                            diagCategoryCard(
                                "Latency",
                                result: DiagnosticCategoryResult(
                                    ok: rep.latency.ok,
                                    status: nil,
                                    latencyMs: rep.latency.latencyMs,
                                    detail: rep.latency.detail
                                ),
                                palette: p
                            )
                        }
                    }

                    // 5. Speedtest results
                    if let st = speedtest {
                        Text(L10n.t("测速结果", "Speedtest"))
                            .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
                            .foregroundStyle(p.textSecondary)
                            .padding(.leading, 6)

                        if st.ok {
                            HStack(spacing: 8) {
                                speedTile(L10n.t("延迟", "Ping"), value: "\(st.rttMs) ms", palette: p)
                                speedTile(L10n.t("下载", "Download"), value: st.downloadMbps.map { "\($0) Mbps" } ?? "—", palette: p)
                                speedTile(L10n.t("上传", "Upload"), value: st.uploadMbps.map { "\($0) Mbps" } ?? "—", palette: p)
                            }
                            .padding(12)
                            .background(p.bgCard)
                            .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(p.border, lineWidth: 1))
                        } else {
                            Text(L10n.t("测速失败：\(st.error ?? "不可达")", "Speedtest failed: \(st.error ?? "unreachable")"))
                                .font(.system(size: 13))
                                .foregroundStyle(p.danger)
                                .padding(14)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(p.bgCard)
                                .clipShape(RoundedRectangle(cornerRadius: 16, style: .continuous))
                                .overlay(RoundedRectangle(cornerRadius: 16, style: .continuous).stroke(p.border, lineWidth: 1))
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 32)
            }
        }
        .background((scheme == .dark ? p.bgPaper : p.bgSidebar).ignoresSafeArea())
        .navigationBarBackButtonHidden(true)
        .enableInteractivePopGesture()
        .task {
            if report == nil {
                await runDiagnostics()
            }
        }
    }

    private func runDiagnostics() async {
        guard !diagRunning else { return }
        diagRunning = true
        let rep = await RokBotNetworkDiagnostics.run(
            http: session.http,
            sseState: session.connectionState,
            routeMode: session.routeMode
        )
        report = rep
        diagRunning = false
        if rep.ok { RokBotHaptics.confirm() } else { RokBotHaptics.reject() }
    }

    private func runSpeedtest() async {
        guard !speedRunning else { return }
        speedRunning = true
        let res = await RokBotNetworkDiagnostics.runSpeedtest(http: session.http)
        speedtest = res
        speedRunning = false
        if res.ok {
            RokBotHaptics.confirm()
        } else {
            RokBotHaptics.reject()
            session.showToast(L10n.t("测速失败：\(res.error ?? "不可达")", "Speedtest failed: \(res.error ?? "unreachable")"))
        }
    }

    private func copyReport() {
        guard let current = report else { return }
        let text = RokBotNetworkDiagnostics.formatReportText(
            current,
            speedtest: speedtest,
            appVersion: appVersion,
            deviceId: session.hostProfile?.deviceId
        )
        #if canImport(UIKit)
        UIPasteboard.general.string = text
        #endif
        RokBotHaptics.confirm()
        session.showToast(L10n.t("已复制诊断报告", "Diagnostics report copied"))
    }

    private func hintText(for rep: NetworkDiagnosticsReport) -> String {
        if rep.api.status == 401 || rep.api.status == 403 {
            return L10n.t(
                "服务器可达，但设备登录凭证已失效（HTTP \(rep.api.status ?? 401)）。请重新登录配对。",
                "Host is reachable, but this device session was rejected (HTTP \(rep.api.status ?? 401)). Please sign in again."
            )
        }
        return L10n.t(
            "当前无法访问 Host。请检查本机网络、Host 服务状态、中继服务器，以及代理或防火墙设置。",
            "Unable to reach Host. Check device network, Host status, relay server, or proxy/firewall settings."
        )
    }

    private func diagKvRow(_ label: String, value: String, monospace: Bool = true, palette p: RokBotPalette) -> some View {
        HStack {
            Text(label)
                .font(.system(size: 13.5))
                .foregroundStyle(p.textSecondary)
            Spacer(minLength: 12)
            Text(value)
                .font(monospace ? .system(size: 12.5, weight: .medium, design: .monospaced) : .system(size: 13, weight: .medium))
                .foregroundStyle(p.textPrimary)
                .lineLimit(1)
                .truncationMode(.middle)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private func diagCategoryCard(_ label: String, result: DiagnosticCategoryResult, palette p: RokBotPalette) -> some View {
        let tone = result.ok ? p.success : p.danger
        return VStack(alignment: .leading, spacing: 6) {
            HStack {
                Text(label)
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
                Spacer()
                Text("\(result.ok ? "OK" : "FAIL") · \(result.latencyMs)ms")
                    .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(tone)
                    .padding(.horizontal, 9)
                    .padding(.vertical, 3)
                    .background(tone.opacity(0.14))
                    .clipShape(Capsule())
            }
            Text(RokBotNetworkDiagnostics.redact(result.detail))
                .font(.system(size: 12.5))
                .foregroundStyle(p.textSecondary)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(p.border, lineWidth: 1))
    }

    private func speedTile(_ label: String, value: String, palette p: RokBotPalette) -> some View {
        VStack(spacing: 3) {
            Text(label)
                .font(.system(size: 11))
                .foregroundStyle(p.textMuted)
            Text(value)
                .font(.system(size: 13, weight: .semibold, design: .monospaced))
                .foregroundStyle(p.textPrimary)
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 10)
        .padding(.horizontal, 6)
        .background(p.bgSurface2)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
    }
}

extension PickedMediaTransferable {
    @MainActor
    static func loadBoundedAvatarImage(from item: PhotosPickerItem) async -> (image: UIImage?, errorMessage: String?) {
        do {
            guard let picked = try? await item.loadTransferable(type: PickedMediaTransferable.self) else {
                return (nil, L10n.t("无法打开此图片，请重新选择", "Couldn't open this photo. Choose another."))
            }
            let data = try await LibraryUploadLimit.readBoundedFileOffMain(
                at: picked.fileURL,
                securityScoped: false,
                deleteTempFileOnFinish: true,
                maxBytes: AvatarCropMath.maxSourceBytes
            )
            guard let image = UIImage(data: data) else {
                return (nil, L10n.t("无法解析此图片，请重新选择", "Couldn't open this photo. Choose another."))
            }
            return (image, nil)
        } catch let readError as LibraryUploadLimit.ReadError {
            switch readError {
            case .fileTooLarge:
                return (nil, readError.localizedDescription)
            case .unreadableFile:
                return (nil, L10n.t("无法打开此图片，请重新选择", "Couldn't open this photo. Choose another."))
            }
        } catch {
            return (nil, error.localizedDescription)
        }
    }
}
