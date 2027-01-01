import PhotosUI
import RokBotCore
import SwiftUI
import UIKit
import UniformTypeIdentifiers

// MARK: - Formatting & Cron Helpers

/// Formats token counts cleanly so sub-1000 values never collapse to `"0k"`:
/// e.g. `481 / 128K (0%)`, `1.2K / 128K (1%)`, `64K / 128K (50%)`.
func formatContextWindowLabel(usedTokens: Int, contextWindowTokens: Int) -> String {
    let safeUsed = max(0, usedTokens)
    let safeWindow = max(1, contextWindowTokens)
    let pct = min(100, max(0, Int((Double(safeUsed) / Double(safeWindow) * 100.0).rounded())))
    return "\(formatCompactTokenCount(safeUsed)) / \(formatCompactTokenCount(safeWindow)) (\(pct)%)"
}

private func formatCompactTokenCount(_ tokens: Int) -> String {
    let absVal = abs(tokens)
    if L10n.isChinese {
        if absVal >= 100_000_000 {
            let s = String(format: "%.2f", Double(tokens) / 100_000_000.0).replacingOccurrences(of: #"\.?0+$"#, with: "", options: .regularExpression)
            return "\(s)亿"
        }
        if absVal >= 10_000 {
            let s = absVal >= 1_000_000 ? String(format: "%.0f", Double(tokens) / 10_000.0) : String(format: "%.1f", Double(tokens) / 10_000.0).replacingOccurrences(of: ".0", with: "")
            return "\(s)万"
        }
        return "\(tokens)"
    }
    if absVal < 1_000 {
        return "\(tokens)"
    }
    if absVal < 1_000_000 {
        if absVal % 1_000 == 0 || absVal >= 10_000 {
            return "\(tokens / 1_000)K"
        }
        return String(format: "%.1fK", Double(tokens) / 1_000.0)
    }
    if absVal >= 1_000_000_000 {
        let s = String(format: "%.2f", Double(tokens) / 1_000_000_000.0).replacingOccurrences(of: #"\.?0+$"#, with: "", options: .regularExpression)
        return "\(s)B"
    }
    if absVal % 1_000_000 == 0 {
        return "\(tokens / 1_000_000)M"
    }
    return String(format: "%.1fM", Double(tokens) / 1_000_000.0)
}

private let routineCommonTimeZones: [String] = [
    "UTC",
    "America/Los_Angeles",
    "America/New_York",
    "Europe/London",
    "Europe/Berlin",
    "Asia/Shanghai",
    "Asia/Tokyo",
    "Asia/Singapore",
]

private func routineGregorianCalendar() -> Calendar {
    var calendar = Calendar(identifier: .gregorian)
    calendar.timeZone = TimeZone.current
    return calendar
}

private func routineTimeDate(hour: Int, minute: Int) -> Date {
    let calendar = routineGregorianCalendar()
    let clampedHour = min(23, max(0, hour))
    let clampedMinute = min(59, max(0, minute))
    let components = DateComponents(
        year: 2001,
        month: 1,
        day: 1,
        hour: clampedHour,
        minute: clampedMinute
    )
    return calendar.date(from: components) ?? Date(timeIntervalSince1970: 0)
}

private func routineHourMinute(from date: Date) -> (hour: Int, minute: Int) {
    let calendar = routineGregorianCalendar()
    let components = calendar.dateComponents([.hour, .minute], from: date)
    return (
        min(23, max(0, components.hour ?? 0)),
        min(59, max(0, components.minute ?? 0))
    )
}

private func routineFrequencyLabel(_ frequency: VisualCronFrequency) -> String {
    switch frequency {
    case .hourly: return L10n.t("每小时", "Hourly")
    case .daily: return L10n.t("每天", "Daily")
    case .weekdays: return L10n.t("工作日", "Weekdays")
    case .weekly: return L10n.t("每周", "Weekly")
    case .monthly: return L10n.t("每月", "Monthly")
    case .interval: return L10n.t("间隔", "Interval")
    case .custom: return L10n.t("自定义", "Custom")
    }
}

private func routineWeekdayShortLabel(_ day: Int) -> String {
    let safe = min(6, max(0, day))
    if L10n.isChinese {
        return ["日", "一", "二", "三", "四", "五", "六"][safe]
    }
    return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][safe]
}

private func routineTriggerIconName(for triggerType: String) -> String {
    switch triggerType {
    case "webhook": return "globe"
    case "event": return "bolt.fill"
    case "manual": return "hand.tap"
    default: return "clock"
    }
}

private func routineNextRunAtMs(for item: JSONValue) -> Int64? {
    if let ms = item["nextRunAtMs"]?.double ?? item["nextRunAt"]?.double {
        return Int64(ms)
    }
    return nil
}

private func routineTimeZoneId(for item: JSONValue) -> String? {
    item["timeZone"]?.text ?? item["schedule"]?["timeZone"]?.text
}

// MARK: - Shared Camera Picker (with Simulator / No-Camera Graceful Fallback)

struct CameraCapturePicker: UIViewControllerRepresentable {
    var onPicked: (UIImage) -> Void
    var onCancel: () -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onPicked: onPicked, onCancel: onCancel)
    }

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.cameraCaptureMode = .photo
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    final class Coordinator: NSObject, UINavigationControllerDelegate, UIImagePickerControllerDelegate {
        let onPicked: (UIImage) -> Void
        let onCancel: () -> Void

        init(onPicked: @escaping (UIImage) -> Void, onCancel: @escaping () -> Void) {
            self.onPicked = onPicked
            self.onCancel = onCancel
        }

        func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            if let img = (info[.editedImage] ?? info[.originalImage]) as? UIImage {
                onPicked(img)
            } else {
                onCancel()
            }
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            onCancel()
        }
    }
}

// MARK: - Scroll Offset Tracking (72..128pt Nav Title Reveal)

private struct BotDetailScrollOffsetKey: PreferenceKey {
    nonisolated(unsafe) static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = nextValue()
    }
}

// MARK: - Avatar Editor Tab

enum AvatarEditorTab: String, CaseIterable, Identifiable {
    case bot
    case generate
    case upload

    var id: String { rawValue }
}

// MARK: - BotDetailView

struct BotDetailView: View {
    let agentId: String
    @Bindable var session: AppSessionViewModel
    let onBack: () -> Void
    let onDeleted: () -> Void
    let onOpenAgent: (String) -> Void

    @State private var vm: BotDetailViewModel
    @Environment(\.colorScheme) private var scheme

    @State private var showEditSheet = false
    @State private var avatarEditorTab: AvatarEditorTab? = nil
    @State private var showInstructionsSheet = false
    @State private var showRoutinesSheet = false
    @State private var showLibrarySheet = false
    @State private var showContextSheet = false
    @State private var showUsageSheet = false
    @State private var showTaskProgressSheet = false
    @State private var showProactiveSheet = false
    @State private var showModelSheet = false
    @State private var showMembersSheet = false
    @State private var showToolPermissionsSheet = false
    @State private var showSkillsSheet = false
    @State private var showMemorySheet = false
    @State private var showVaultSheet = false
    @State private var showDeleteConfirm = false
    @State private var showCompactConfirm = false
    @State private var isCompacting = false
    @State private var isDuplicating = false
    @State private var vncPayload: VNCLaunchPayload? = nil
    @State private var isOpeningComputer = false
    @State private var titleRevealAlpha: Double = 0

    init(
        agentId: String,
        session: AppSessionViewModel,
        onBack: @escaping () -> Void,
        onDeleted: @escaping () -> Void,
        onOpenAgent: @escaping (String) -> Void
    ) {
        self.agentId = agentId
        self.session = session
        self.onBack = onBack
        self.onDeleted = onDeleted
        self.onOpenAgent = onOpenAgent
        _vm = State(initialValue: BotDetailViewModel(agentId: agentId, session: session))
    }

    private var currentAgent: AgentSummary {
        session.home.agent(for: agentId) ?? vm.agent ?? AgentSummary(id: agentId, name: agentId)
    }

    private func hasCustomAvatar(_ agent: AgentSummary) -> Bool {
        let hasUrl = agent.avatarUrl?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        let hasData = agent.avatarDataUrl?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
        let hasVer = agent.avatarVersion.map { let v = $0.trimmingCharacters(in: .whitespacesAndNewlines); return !v.isEmpty && v != "0" && v.lowercased() != "null" } ?? false
        return hasUrl || hasData || hasVer
    }

    var body: some View {
        let _ = session.language
        let p = RokBotPalette.forScheme(scheme)
        let agent = currentAgent
        let resolvedStyle = session.resolvedAvatarStyle(for: agent)
        let isPinned = session.home.isPinned(agentId)

        ZStack(alignment: .top) {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    GeometryReader { geo in
                        Color.clear
                            .preference(
                                key: BotDetailScrollOffsetKey.self,
                                value: max(0, -geo.frame(in: .named("botDetailScroll")).minY)
                            )
                    }
                    .frame(height: 64)
                    // Hero Section (1:1 ref-09-bot-detail.png + direct tap-avatar-to-edit)
                    VStack(spacing: 10) {
                        Button {
                            RokBotHaptics.tick()
                            avatarEditorTab = (agent.isGroup || hasCustomAvatar(agent)) ? .upload : .bot
                        } label: {
                            AgentAvatarView(
                                agent: agent,
                                members: session.home.memberAvatars(for: agent),
                                size: RokBotSize.detailAvatar,
                                globalStyle: session.globalAvatarStyle,
                                http: session.http
                            )
                        }
                        .buttonStyle(AvatarHeroPressStyle())
                        .accessibilityLabel(L10n.t("编辑头像", "Edit avatar"))

                        Text(agent.name.isEmpty ? agent.id : agent.name)
                            .font(.system(size: 24, weight: .bold))
                            .foregroundStyle(p.textPrimary)
                            .multilineTextAlignment(.center)

                        if !agent.title.isEmpty {
                            Text(agent.title)
                                .font(.system(size: 15))
                                .foregroundStyle(p.textSecondary)
                                .multilineTextAlignment(.center)
                                .padding(.horizontal, 16)
                        }

                        Button {
                            RokBotHaptics.lightClick()
                            showEditSheet = true
                        } label: {
                            Text(L10n.t("编辑", "Edit"))
                                .font(.system(size: 15, weight: .medium))
                                .foregroundStyle(p.textPrimary)
                                .padding(.horizontal, 20)
                                .frame(height: 36)
                                .background(p.bgSurface2)
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .padding(.top, 2)

                        // Hero Quick-Action Pills: Voice, Search, Mute, Pin, Computer
                        ScrollView(.horizontal, showsIndicators: false) {
                            HStack(spacing: 8) {
                                if !agent.isGroup {
                                    heroQuickPill(
                                        icon: "phone.fill",
                                        label: L10n.t("语音通话", "Voice"),
                                        isActive: false,
                                        palette: p
                                    ) {
                                        RokBotHaptics.lightClick()
                                        session.startVoiceCall(agentId: agentId)
                                    }
                                }

                                heroQuickPill(
                                    icon: "magnifyingglass",
                                    label: L10n.t("搜索", "Search"),
                                    isActive: false,
                                    palette: p
                                ) {
                                    RokBotHaptics.lightClick()
                                    session.pendingChatSearchAgentId = agentId
                                    onBack()
                                }

                                heroQuickPill(
                                    icon: agent.notifyOnUpdatesEnabled ? "bell.fill" : "bell.slash.fill",
                                    label: agent.notifyOnUpdatesEnabled ? L10n.t("静音", "Mute") : L10n.t("已静音", "Muted"),
                                    isActive: !agent.notifyOnUpdatesEnabled,
                                    palette: p
                                ) {
                                    RokBotHaptics.tick()
                                    Task { try? await vm.toggleNotifications() }
                                }

                                heroQuickPill(
                                    icon: isPinned ? "pin.fill" : "pin",
                                    label: isPinned ? L10n.t("已置顶", "Pinned") : L10n.t("置顶", "Pin"),
                                    isActive: isPinned,
                                    palette: p
                                ) {
                                    RokBotHaptics.tick()
                                    Task { try? await session.home.togglePin(agentId) }
                                }

                                if !agent.isGroup {
                                    heroQuickPill(
                                        icon: "desktopcomputer",
                                        label: L10n.t("电脑", "Computer"),
                                        isActive: vm.computerStatus.state.lowercased() == "running",
                                        isBusy: vm.isEnsuringComputer || isOpeningComputer,
                                        palette: p
                                    ) {
                                        guard !vm.isEnsuringComputer, !isOpeningComputer else { return }
                                        Task { await openComputer() }
                                    }
                                }
                            }
                            .padding(.horizontal, 8)
                        }
                        .padding(.top, 6)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.top, 6)
                    .padding(.bottom, 6)

                    // Group Members Card (Groups only)
                    if agent.isGroup {
                        let memberNames = agent.memberIds.compactMap { session.home.agent(for: $0)?.name }.joined(separator: ", ")
                        RokBotCardGroup {
                            detailSubtitleRow(
                                icon: "person.2",
                                title: L10n.t("群成员 (\(agent.memberIds.count)/6)", "Members (\(agent.memberIds.count)/6)"),
                                subtitle: memberNames.isEmpty ? L10n.t("点击管理成员", "Tap to manage members") : memberNames,
                                palette: p
                            ) {
                                showMembersSheet = true
                            }
                        }
                    }

                    // Section 1: Model & Status (1:1 r7-android-bot-detail.png)
                    detailSectionLabel(L10n.t("模型与状态", "Model & Status"), palette: p)
                    RokBotCardGroup {
                        if !agent.isGroup {
                            let modelSubtitle: String = {
                                let base: String
                                if let overrideId = vm.modelProfileId, !overrideId.isEmpty {
                                    base = vm.modelProfileName ?? overrideId
                                } else if let defName = vm.modelProfileName, !defName.isEmpty {
                                    base = L10n.t("跟随默认 (\(defName))", "Follow default (\(defName))")
                                } else {
                                    return L10n.t("跟随默认", "Follow default")
                                }
                                if vm.modelEffort != "default", !vm.modelEffort.isEmpty {
                                    return "\(base) · \(ModelSummaryProfile.effortLabel(vm.modelEffort))"
                                }
                                return base
                            }()
                            detailSubtitleRow(
                                title: L10n.t("模型", "Model"),
                                subtitle: modelSubtitle,
                                palette: p
                            ) {
                                showModelSheet = true
                            }
                            RokBotDivider()

                            detailSubtitleRow(
                                title: L10n.t("用量", "Usage"),
                                subtitle: L10n.t("查看 Token 用量与请求统计", "View token usage & requests"),
                                palette: p
                            ) {
                                showUsageSheet = true
                            }
                            RokBotDivider()
                        }

                        // Context Window with exact < 1000 token formatting + multi-thread aggregate
                        let used = vm.contextInfo?["usedTokens"]?.int ?? 0
                        let win = vm.contextInfo?["contextWindowTokens"]?.int ?? 0
                        let hasCtx = vm.contextInfo != nil && win > 0
                        let aggObj = vm.contextInfo?["aggregate"]?.object
                        let workerArrCount = vm.contextInfo?["workers"]?.array?.count ?? 0
                        let workerCount = aggObj?["workerCount"]?.int ?? workerArrCount
                        let maxWorkerPct = aggObj?["maxWorkerUsagePercent"]?.double ?? 0
                        let baseSubtitle = hasCtx
                            ? formatContextWindowLabel(usedTokens: used, contextWindowTokens: win)
                            : L10n.t("查看上下文占用与摘要", "Inspect context usage & summary")
                        let ctxSubtitle = workerCount > 0
                            ? "\(baseSubtitle) · +\(workerCount) \(L10n.t("子线程", "workers")) (\(L10n.t("最高", "max")) \(Int(maxWorkerPct.rounded()))%)"
                            : baseSubtitle

                        VStack(spacing: 0) {
                            detailSubtitleRow(
                                title: L10n.t("上下文窗口", "Context Window"),
                                subtitle: ctxSubtitle,
                                palette: p
                            ) {
                                showContextSheet = true
                            }
                            if hasCtx {
                                let mainRatio = min(1.0, max(0.0, Double(used) / Double(max(1, win))))
                                let overallRatio = max(mainRatio, min(1.0, max(0.0, maxWorkerPct / 100.0)))
                                GeometryReader { geo in
                                    ZStack(alignment: .leading) {
                                        Capsule()
                                            .fill(p.bgSurface2)
                                            .frame(height: 4)
                                        Capsule()
                                            .fill(overallRatio >= 0.9 ? p.danger : (overallRatio >= 0.75 ? p.warning : p.accent))
                                            .frame(width: mainRatio > 0 ? max(4, geo.size.width * mainRatio) : 0, height: 4)
                                    }
                                }
                                .frame(height: 4)
                                .padding(.horizontal, 16)
                                .padding(.bottom, 12)
                            }
                        }

                        RokBotDivider()

                        // Task Progress
                        let taskSubtitle: String = {
                            if let summary = agent.activeProgress?.summary, !summary.isEmpty { return summary }
                            if let title = agent.activeProgress?.title, !title.isEmpty { return title }
                            return L10n.t("查看任务进度与后台状态", "View task progress & background status")
                        }()
                        detailSubtitleRow(
                            title: L10n.t("任务进度", "Task Progress"),
                            subtitle: taskSubtitle,
                            palette: p
                        ) {
                            showTaskProgressSheet = true
                        }

                        if !agent.isGroup {
                            RokBotDivider()
                            detailSubtitleRow(
                                title: L10n.t("主动互动", "Proactive Interaction"),
                                subtitle: L10n.t("配置主动关怀、频率与人设", "Configure proactive check-ins & persona"),
                                palette: p
                            ) {
                                showProactiveSheet = true
                            }
                        }
                    }

                    // Card 2: Library, Computer (non-group), Routines (1:1 r7-android-bot-detail.png)
                    RokBotCardGroup {
                        detailRow(
                            icon: "folder",
                            title: L10n.t("资料库", "Library"),
                            trailing: vm.libraryFiles.isEmpty ? nil : "\(vm.libraryFiles.count)",
                            palette: p
                        ) {
                            showLibrarySheet = true
                        }
                        if !agent.isGroup {
                            RokBotDivider()
                            VStack(spacing: 0) {
                                detailRow(
                                    icon: "desktopcomputer",
                                    title: L10n.t("电脑", "Computer"),
                                    trailing: (vm.isEnsuringComputer || isOpeningComputer)
                                        ? L10n.t("启动中…", "Starting…")
                                        : computerStateLabel(vm.computerStatus.state),
                                    palette: p
                                ) {
                                    guard !vm.isEnsuringComputer, !isOpeningComputer else { return }
                                    Task { await openComputer() }
                                }
                                if vm.isEnsuringComputer || isOpeningComputer {
                                    ProgressView()
                                        .progressViewStyle(.linear)
                                        .tint(p.accent)
                                        .padding(.horizontal, 16)
                                        .padding(.bottom, 10)
                                }
                            }
                        }
                        RokBotDivider()
                        detailRow(
                            icon: "clock",
                            title: L10n.t("例行任务", "Routines"),
                            trailing: vm.automations.isEmpty ? nil : "\(vm.automations.count)",
                            palette: p
                        ) {
                            showRoutinesSheet = true
                        }
                    }

                    PluginSlotRenderer(
                        slot: PluginSlotLocation.botDetailSections,
                        agentId: agentId,
                        session: session
                    )

                    // Card 3: Instructions, Skills, Tools & Permissions, Appearance Style (Bots only!)
                    RokBotCardGroup {
                        detailSubtitleRow(
                            icon: "doc.text",
                            title: L10n.t("指令", "Instructions"),
                            subtitle: agent.description.isEmpty
                                ? L10n.t("点击设置 Bot 人设与指令", "Tap to set instructions")
                                : agent.description,
                            palette: p
                        ) {
                            showInstructionsSheet = true
                        }
                        if !agent.isGroup {
                            RokBotDivider()
                            detailRow(
                                icon: "brain.head.profile",
                                title: L10n.t("记忆", "Memory"),
                                trailing: vm.memoryDocument.items.isEmpty ? nil : "\(vm.memoryDocument.items.count)",
                                palette: p
                            ) {
                                showMemorySheet = true
                            }
                            RokBotDivider()
                            detailRow(
                                icon: "wand.and.stars",
                                title: L10n.t("技能", "Skills"),
                                trailing: vm.skills.isEmpty ? nil : "\(vm.skills.count)",
                                palette: p
                            ) {
                                showSkillsSheet = true
                            }
                            RokBotDivider()
                            detailRow(
                                icon: "lock.shield",
                                title: L10n.t("工具与权限", "Tools & Permissions"),
                                trailing: vm.toolPermissions.defaultLevel.label,
                                palette: p
                            ) {
                                showToolPermissionsSheet = true
                            }
                            RokBotDivider()
                            detailRow(
                                icon: "key.fill",
                                title: L10n.t("密钥保险库", "Vault Secrets"),
                                trailing: nil,
                                palette: p
                            ) {
                                showVaultSheet = true
                            }
                            RokBotDivider()
                            detailRow(
                                icon: "paintpalette",
                                title: L10n.t("外观样式", "Appearance Style"),
                                trailing: L10n.isChinese ? resolvedStyle.nameZh : resolvedStyle.nameEn,
                                palette: p
                            ) {
                                RokBotHaptics.tick()
                                avatarEditorTab = .bot
                            }
                        }
                    }

                    // Card 4: Compact Context & Notifications
                    RokBotCardGroup {
                        VStack(spacing: 0) {
                            Button {
                                guard !isCompacting else { return }
                                RokBotHaptics.tick()
                                showCompactConfirm = true
                            } label: {
                                HStack(spacing: 12) {
                                    Image(systemName: "arrow.down.right.and.arrow.up.left")
                                        .font(.system(size: 16))
                                        .foregroundStyle(p.textSecondary)
                                        .frame(width: 24)
                                    Text(isCompacting
                                         ? L10n.t("正在压缩上下文…", "Compacting context…")
                                         : L10n.t("立即压缩上下文", "Compact context now"))
                                        .font(.system(size: RokBotType.navRowSize))
                                        .foregroundStyle(isCompacting ? p.textMuted : p.textPrimary)
                                    Spacer()
                                }
                                .padding(.horizontal, 16)
                                .frame(minHeight: RokBotSize.rowMin)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .disabled(isCompacting)

                            if isCompacting {
                                ProgressView()
                                    .progressViewStyle(.linear)
                                    .tint(p.accent)
                                    .padding(.horizontal, 16)
                                    .padding(.bottom, 10)
                            }
                        }

                        RokBotDivider()

                        HStack(spacing: 12) {
                            Image(systemName: "bell")
                                .font(.system(size: 16))
                                .foregroundStyle(p.textSecondary)
                                .frame(width: 24)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(L10n.t("通知", "Notifications"))
                                    .font(.system(size: RokBotType.navRowSize))
                                    .foregroundStyle(p.textPrimary)
                                Text(L10n.t("当 Bot 完成或等待你时通知", "Get notified when this Bot finishes or is waiting for you"))
                                    .font(.system(size: 13))
                                    .foregroundStyle(p.textSecondary)
                            }
                            Spacer()
                            Toggle("", isOn: Binding(
                                get: { agent.notifyOnUpdatesEnabled },
                                set: { _ in Task { try? await vm.toggleNotifications() } }
                            ))
                            .labelsHidden()
                            .toggleStyle(RokBotMonochromeToggleStyle())
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 32)
            }
            .coordinateSpace(name: "botDetailScroll")
            .onPreferenceChange(BotDetailScrollOffsetKey.self) { val in
                let clamped = min(max(val - 72.0, 0.0), 56.0)
                let nextAlpha = Double(clamped / 56.0)
                if nextAlpha != titleRevealAlpha && (nextAlpha == 0 || nextAlpha == 1 || abs(nextAlpha - titleRevealAlpha) >= 0.02) {
                    titleRevealAlpha = nextAlpha
                }
            }

            // Floating frosted top bar with scroll-linked title reveal [72..128pt]
            ZStack(alignment: .top) {
                LinearGradient(
                    colors: [p.bgPaper, p.bgPaper.opacity(0.86 + 0.12 * titleRevealAlpha), p.bgPaper.opacity(0.45 * titleRevealAlpha)],
                    startPoint: .top,
                    endPoint: .bottom
                )
                .frame(height: 72)
                .allowsHitTesting(false)

                HStack {
                    Button {
                        RokBotHaptics.lightClick()
                        onBack()
                    } label: {
                        Image(systemName: "chevron.left")
                            .font(.system(size: 20, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 42, height: 42)
                            .rokBotGlassPill(in: Circle(), palette: p, scheme: scheme)
                    }
                    .buttonStyle(.plain)
                    .frame(minWidth: RokBotSize.minTouchTarget, minHeight: RokBotSize.minTouchTarget)
                    .accessibilityLabel(L10n.t("返回", "Back"))

                    Spacer(minLength: 8)

                    Text(agent.name.isEmpty ? agent.id : agent.name)
                        .font(.system(size: 16, weight: .semibold))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(1)
                        .opacity(titleRevealAlpha)
                        .offset(y: (1.0 - titleRevealAlpha) * 6.0)

                    Spacer(minLength: 8)

                    Menu {
                        Button {
                            showEditSheet = true
                        } label: {
                            Label(L10n.t("编辑资料", "Edit profile"), systemImage: "pencil")
                        }
                        if !agent.isGroup {
                            Button {
                                guard !isDuplicating else { return }
                                isDuplicating = true
                                Task {
                                    defer { isDuplicating = false }
                                    if let dup = try? await vm.duplicate() {
                                        RokBotHaptics.confirm()
                                        onOpenAgent(dup.id)
                                    } else {
                                        RokBotHaptics.reject()
                                    }
                                }
                            } label: {
                                Label(L10n.t("复制 Bot", "Duplicate"), systemImage: "doc.on.doc")
                            }
                            .disabled(isDuplicating)
                        }
                        Divider()
                        Button(role: .destructive) {
                            showDeleteConfirm = true
                        } label: {
                            Label(
                                agent.isGroup ? L10n.t("删除群聊", "Delete group") : L10n.t("删除 Bot", "Delete"),
                                systemImage: "trash"
                            )
                        }
                    } label: {
                        Image(systemName: "ellipsis")
                            .font(.system(size: 20, weight: .medium))
                            .foregroundStyle(p.textPrimary)
                            .frame(width: 42, height: 42)
                            .rokBotGlassPill(in: Circle(), palette: p, scheme: scheme)
                    }
                    .accessibilityLabel(L10n.t("更多", "More"))
                }
                .padding(.horizontal, RokBotPad.headerHorizontal)
                .padding(.vertical, RokBotPad.headerVertical)
            }
        }
        .background(p.bgSidebar.ignoresSafeArea())
        .navigationBarBackButtonHidden(true)
        .enableInteractivePopGesture()
        .task {
            await vm.load()
            await session.refreshPluginRuntime(agentId: agentId)
        }
        .confirmationDialog(
            agent.isGroup ? L10n.t("删除群聊？", "Delete group?") : L10n.t("删除 Bot？", "Delete Bot?"),
            isPresented: $showDeleteConfirm,
            titleVisibility: .visible
        ) {
            Button(L10n.t("删除", "Delete"), role: .destructive) {
                Task {
                    do {
                        try await vm.deleteBot()
                        RokBotHaptics.confirm()
                        onDeleted()
                    } catch {
                        RokBotHaptics.reject()
                    }
                }
            }
            Button(L10n.t("取消", "Cancel"), role: .cancel) {}
        }
        .alert(L10n.t("立即压缩上下文？", "Compact context now?"), isPresented: $showCompactConfirm) {
            Button(L10n.t("立即压缩", "Compact Now")) {
                isCompacting = true
                Task {
                    await vm.compactContext()
                    isCompacting = false
                }
            }
            Button(L10n.t("取消", "Cancel"), role: .cancel) {}
        } message: {
            Text(L10n.t("将立即对此 Bot 的上下文生成摘要（原始对话记录会保留，会消耗少量模型 Token）。", "Summarizes older conversation turns immediately (original transcript is preserved; uses a small number of tokens)."))
        }
        .fullScreenCover(isPresented: $showEditSheet) {
            EditBotProfileSheet(
                agent: currentAgent,
                session: session,
                onOpenAvatarEditor: { tab in
                    showEditSheet = false
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.12) {
                        avatarEditorTab = tab
                    }
                },
                onSave: { name, title, desc, voiceId, voiceSpeed, voiceChanged in
                    try await vm.updateProfile(name: name, title: title, description: desc)
                    if !currentAgent.isGroup && voiceChanged {
                        _ = try? await session.http.setVoicePreference(agentId: agentId, voiceId: voiceId, speed: voiceSpeed)
                    }
                }
            )
        }
        .fullScreenCover(item: $avatarEditorTab) { initialTab in
            BotAvatarEditorSheet(
                agent: currentAgent,
                session: session,
                vm: vm,
                initialTab: initialTab
            )
        }
        .sheet(isPresented: $showInstructionsSheet) {
            EditInstructionsSheet(agent: currentAgent) { desc in
                try? await vm.updateProfile(name: currentAgent.name, title: currentAgent.title, description: desc)
            }
        }
        .sheet(isPresented: $showRoutinesSheet) {
            RoutinesSheet(vm: vm, session: session)
        }
        .sheet(isPresented: $showLibrarySheet) {
            LibraryFilesSheet(vm: vm, http: session.http)
        }
        .sheet(isPresented: $showContextSheet) {
            ContextInspectorSheet(agentId: agentId, session: session)
        }
        .sheet(isPresented: $showUsageSheet) {
            BotUsageSheet(session: session, agentId: agentId)
        }
        .sheet(isPresented: $showTaskProgressSheet) {
            BotTaskProgressSheet(agent: currentAgent)
        }
        .sheet(isPresented: $showProactiveSheet) {
            NavigationStack {
                RokBotProactiveSettingsView(
                    agentId: agentId,
                    agentName: currentAgent.name,
                    session: session
                )
            }
        }
        .sheet(isPresented: $showModelSheet) {
            BotModelPickerSheet(vm: vm)
        }
        .sheet(isPresented: $showMembersSheet) {
            GroupMembersSheet(
                vm: vm,
                session: session,
                allBots: session.home.agents.filter { !$0.isGroup && !$0.isHiddenFromSidebar }
            )
        }
        .sheet(isPresented: $showToolPermissionsSheet) {
            BotToolPermissionsSheet(vm: vm)
        }
        .sheet(isPresented: $showSkillsSheet) {
            BotSkillsSheet(vm: vm)
        }
        .sheet(isPresented: $showMemorySheet) {
            BotMemorySheet(vm: vm)
        }
        .sheet(isPresented: $showVaultSheet) {
            VaultSecretsView(session: session, initialAgentId: agentId, isPresentedAsSheet: true)
        }
        .fullScreenCover(item: $vncPayload) { payload in
            VNCWebViewSheet(
                title: currentAgent.name,
                payload: payload,
                http: session.http,
                availableBots: session.home.agents.filter { !$0.isGroup && !$0.isHiddenFromSidebar },
                onHandBack: { targetAgentId in
                    Task {
                        if targetAgentId == agentId {
                            await vm.handBackComputer()
                        } else {
                            try? await session.http.handBackForeverBox(id: targetAgentId)
                        }
                    }
                }
            )
        }
    }

    private func heroQuickPill(
        icon: String,
        label: String,
        isActive: Bool,
        isBusy: Bool = false,
        palette p: RokBotPalette,
        action: @escaping () -> Void
    ) -> some View {
        Button(action: action) {
            HStack(spacing: 5) {
                if isBusy {
                    ProgressView()
                        .scaleEffect(0.65)
                        .tint(isActive ? p.accentText : p.textPrimary)
                } else {
                    Image(systemName: icon)
                        .font(.system(size: 15.5, weight: .semibold))
                }
                Text(label)
                    .font(.system(size: 13.5, weight: .medium))
            }
            .foregroundStyle(isActive ? p.accentText : p.textPrimary)
            .padding(.horizontal, 14)
            .frame(height: 36)
            .background(isActive ? p.accent : p.bgSurface2)
            .clipShape(Capsule())
            .overlay(Capsule().stroke(isActive ? Color.clear : p.borderSubtle, lineWidth: 1))
        }
        .buttonStyle(RokBotTactileButtonStyle())
        .disabled(isBusy)
    }

    private func detailSectionLabel(_ title: String, palette p: RokBotPalette) -> some View {
        Text(title)
            .font(.system(size: 13, weight: .medium))
            .foregroundStyle(p.textMuted)
            .padding(.leading, 8)
            .padding(.top, 4)
    }

    private func detailRow(
        icon: String,
        title: String,
        trailing: String? = nil,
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
                Text(title)
                    .font(.system(size: 16.5))
                    .foregroundStyle(p.textPrimary)
                Spacer()
                if let trailing, !trailing.isEmpty {
                    Text(trailing)
                        .font(.system(size: 14))
                        .foregroundStyle(p.textMuted)
                }
                ChevronGlyph()
            }
            .padding(.horizontal, 16)
            .frame(minHeight: 56)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func detailSubtitleRow(
        icon: String? = nil,
        title: String,
        subtitle: String,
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

    private func computerStateLabel(_ state: String) -> String {
        switch state.lowercased() {
        case "running": return L10n.t("运行中", "Running")
        case "starting", "booting", "initializing": return L10n.t("启动中", "Starting")
        case "error": return L10n.t("异常", "Error")
        default: return L10n.t("空闲", "Idle")
        }
    }

    private func openComputer() async {
        guard !isOpeningComputer else { return }
        isOpeningComputer = true
        defer { isOpeningComputer = false }
        RokBotHaptics.tick()
        vncPayload = VNCLaunchPayload(agentId: agentId, interactive: false)
    }
}

// MARK: - Edit Bot / Group Profile Sheet (1:1 Android EditBotProfileSheet)

private struct EditBotProfileSheet: View {
    let agent: AgentSummary
    @Bindable var session: AppSessionViewModel
    let onOpenAvatarEditor: (AvatarEditorTab) -> Void
    let onSave: (String, String, String, String?, Double?, Bool) async throws -> Void

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var name: String
    @State private var title: String
    @State private var description: String
    @State private var voiceOptions: VoiceOptionsResponse?
    @State private var selectedVoiceId: String? = nil
    @State private var selectedSpeed: Double = 1.0
    @State private var voiceChanged: Bool = false
    @State private var isSaving: Bool = false
    @State private var showDiscardAlert: Bool = false

    init(
        agent: AgentSummary,
        session: AppSessionViewModel,
        onOpenAvatarEditor: @escaping (AvatarEditorTab) -> Void,
        onSave: @escaping (String, String, String, String?, Double?, Bool) async throws -> Void
    ) {
        self.agent = agent
        self.session = session
        self.onOpenAvatarEditor = onOpenAvatarEditor
        self.onSave = onSave
        _name = State(initialValue: agent.name)
        _title = State(initialValue: agent.title)
        _description = State(initialValue: agent.description)
    }

    private var isDirty: Bool {
        name.trimmingCharacters(in: .whitespacesAndNewlines) != agent.name.trimmingCharacters(in: .whitespacesAndNewlines)
            || title.trimmingCharacters(in: .whitespacesAndNewlines) != agent.title.trimmingCharacters(in: .whitespacesAndNewlines)
            || description.trimmingCharacters(in: .whitespacesAndNewlines) != agent.description.trimmingCharacters(in: .whitespacesAndNewlines)
            || voiceChanged
    }

    private var availableSpeeds: [Double] {
        let fromHost = (voiceOptions?.speeds ?? []).filter { $0 >= 0.5 && $0 <= 2.0 }
        return fromHost.isEmpty ? [0.75, 1.0, 1.25, 1.5] : fromHost
    }

    private var currentVoiceLabel: String {
        guard let selectedVoiceId, !selectedVoiceId.isEmpty else {
            return L10n.t("自动", "Automatic")
        }
        return voiceOptions?.voices.first(where: { $0.id == selectedVoiceId })?.name ?? selectedVoiceId
    }

    private func requestClose() {
        guard !isSaving else { return }
        if isDirty {
            showDiscardAlert = true
        } else {
            dismiss()
        }
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let liveAgent = session.home.agent(for: agent.id) ?? agent

        VStack(spacing: 0) {
            // Top Bar: [ < Back | "Edit Bot" | Done ]
            ZStack {
                HStack {
                    CircleIconButton(systemName: "chevron.left", accessibilityLabel: L10n.t("返回", "Back")) {
                        requestClose()
                    }
                    Spacer()
                    Button {
                        if !isDirty {
                            dismiss()
                            return
                        }
                        isSaving = true
                        Task {
                            do {
                                try await onSave(
                                    name.trimmingCharacters(in: .whitespacesAndNewlines),
                                    title.trimmingCharacters(in: .whitespacesAndNewlines),
                                    description.trimmingCharacters(in: .whitespacesAndNewlines),
                                    selectedVoiceId,
                                    selectedSpeed,
                                    voiceChanged
                                )
                                RokBotHaptics.confirm()
                                isSaving = false
                                dismiss()
                            } catch {
                                RokBotHaptics.reject()
                                isSaving = false
                            }
                        }
                    } label: {
                        Group {
                            if isSaving {
                                ProgressView().tint(p.accentText)
                            } else {
                                Text(L10n.t("完成", "Done"))
                                    .font(.system(size: 15, weight: .semibold))
                                    .foregroundStyle(p.accentText)
                            }
                        }
                        .padding(.horizontal, 18)
                        .frame(height: 38)
                        .background(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? p.accent.opacity(0.3) : p.accent)
                        .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || isSaving)
                }

                Text(agent.isGroup ? L10n.t("编辑群聊", "Edit Group") : L10n.t("编辑 Bot", "Edit Bot"))
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
            }
            .padding(.horizontal, RokBotPad.headerHorizontal)
            .padding(.vertical, RokBotPad.headerVertical)

            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    // Centered 96pt Hero Avatar with circular white pencil badge
                    HStack {
                        Spacer()
                        Button {
                            RokBotHaptics.tick()
                            onOpenAvatarEditor(agent.isGroup ? .upload : .bot)
                        } label: {
                            ZStack(alignment: .bottomTrailing) {
                                AgentAvatarView(
                                    agent: liveAgent,
                                    members: session.home.memberAvatars(for: liveAgent),
                                    size: RokBotSize.detailAvatar,
                                    globalStyle: session.globalAvatarStyle,
                                    http: session.http
                                )
                                Image(systemName: "pencil")
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(p.textPrimary)
                                    .frame(width: 32, height: 32)
                                    .background(Circle().fill(p.bgCard))
                                    .overlay(Circle().stroke(p.border, lineWidth: 1))
                                    .shadow(color: p.shadowAmbient, radius: 4, y: 2)
                                    .offset(x: 2, y: 2)
                            }
                        }
                        .buttonStyle(AvatarHeroPressStyle())
                        .disabled(isSaving)
                        .accessibilityLabel(L10n.t("编辑头像", "Edit avatar"))
                        Spacer()
                    }
                    .padding(.vertical, 8)

                    // Name Card
                    sectionTitle(L10n.t("名称", "Name"), palette: p)
                    RokBotCardGroup {
                        TextField(
                            agent.isGroup ? L10n.t("群聊名称", "Group name") : L10n.t("Bot 名称", "Bot name"),
                            text: Binding(
                                get: { name },
                                set: { name = String($0.prefix(120)) }
                            )
                        )
                        .font(.system(size: 16))
                        .foregroundStyle(p.textPrimary)
                        .disabled(isSaving)
                        .padding(.horizontal, 16)
                        .frame(minHeight: RokBotSize.rowMin)
                    }

                    // Appearance -> Avatar >
                    sectionTitle(L10n.t("外观", "Appearance"), palette: p)
                    RokBotCardGroup {
                        Button {
                            RokBotHaptics.tick()
                            onOpenAvatarEditor(agent.isGroup ? .upload : .bot)
                        } label: {
                            HStack {
                                Text(L10n.t("头像", "Avatar"))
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
                        .disabled(isSaving)
                    }

                    // Voice calls (non-group only)
                    if !agent.isGroup {
                        sectionTitle(L10n.t("语音通话", "Voice calls"), palette: p)
                        RokBotCardGroup {
                            Menu {
                                Button {
                                    if selectedVoiceId != nil {
                                        RokBotHaptics.tick()
                                        selectedVoiceId = nil
                                        voiceChanged = true
                                    }
                                } label: {
                                    if selectedVoiceId == nil {
                                        Label(L10n.t("自动", "Automatic"), systemImage: "checkmark")
                                    } else {
                                        Text(L10n.t("自动", "Automatic"))
                                    }
                                }
                                ForEach(voiceOptions?.voices ?? []) { opt in
                                    Button {
                                        if selectedVoiceId != opt.id {
                                            RokBotHaptics.tick()
                                            selectedVoiceId = opt.id
                                            voiceChanged = true
                                        }
                                    } label: {
                                        let label = opt.name.isEmpty ? opt.id : opt.name
                                        if selectedVoiceId == opt.id {
                                            Label(label, systemImage: "checkmark")
                                        } else {
                                            Text(label)
                                        }
                                    }
                                }
                            } label: {
                                HStack {
                                    Text(L10n.t("音色", "Voice"))
                                        .font(.system(size: RokBotType.navRowSize))
                                        .foregroundStyle(p.textPrimary)
                                    Spacer()
                                    Text(currentVoiceLabel)
                                        .font(.system(size: 14))
                                        .foregroundStyle(p.textSecondary)
                                    Image(systemName: "chevron.up.chevron.down")
                                        .font(.system(size: 12))
                                        .foregroundStyle(p.textMuted)
                                }
                                .padding(.horizontal, 16)
                                .frame(minHeight: RokBotSize.rowMin)
                                .contentShape(Rectangle())
                            }
                            .disabled(isSaving)

                            RokBotDivider()

                            Menu {
                                ForEach(availableSpeeds, id: \.self) { spd in
                                    Button {
                                        if selectedSpeed != spd {
                                            RokBotHaptics.tick()
                                            selectedSpeed = spd
                                            voiceChanged = true
                                        }
                                    } label: {
                                        let label = String(format: "%.2gx", spd)
                                        if abs(selectedSpeed - spd) < 0.01 {
                                            Label(label, systemImage: "checkmark")
                                        } else {
                                            Text(label)
                                        }
                                    }
                                }
                            } label: {
                                HStack {
                                    Text(L10n.t("语速", "Speed"))
                                        .font(.system(size: RokBotType.navRowSize))
                                        .foregroundStyle(p.textPrimary)
                                    Spacer()
                                    Text(String(format: "%.2gx", selectedSpeed))
                                        .font(.system(size: 14))
                                        .foregroundStyle(p.textSecondary)
                                    Image(systemName: "chevron.up.chevron.down")
                                        .font(.system(size: 12))
                                        .foregroundStyle(p.textMuted)
                                }
                                .padding(.horizontal, 16)
                                .frame(minHeight: RokBotSize.rowMin)
                                .contentShape(Rectangle())
                            }
                            .disabled(isSaving)
                        }
                    }

                    // Details Card (Title & Instructions)
                    sectionTitle(L10n.t("详细信息", "Details"), palette: p)
                    RokBotCardGroup {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(L10n.t("副标题", "Title"))
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(p.textSecondary)
                            TextField(L10n.t("例如：个人助理", "e.g. Personal Assistant"), text: $title)
                                .font(.system(size: 15))
                                .foregroundStyle(p.textPrimary)
                                .disabled(isSaving)
                        }
                        .padding(.horizontal, 16)
                        .padding(.vertical, 12)

                        RokBotDivider()

                        VStack(alignment: .leading, spacing: 6) {
                            Text(L10n.t("指令", "Instructions"))
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(p.textSecondary)
                            TextEditor(text: $description)
                                .font(.system(size: 15))
                                .foregroundStyle(p.textPrimary)
                                .scrollContentBackground(.hidden)
                                .frame(minHeight: 110)
                                .disabled(isSaving)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 32)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .background(p.bgSidebar.ignoresSafeArea())
        .task {
            if !agent.isGroup {
                voiceOptions = try? await session.http.fetchVoiceOptions()
                if let hostId = session.hostProfile?.hostId,
                   let pref = await session.store.loadVoicePreference(hostId: hostId, agentId: agent.id) {
                    selectedVoiceId = pref.voiceId
                    if let spd = pref.speed { selectedSpeed = spd }
                }
            }
        }
        .alert(L10n.t("放弃未保存的更改？", "Discard changes?"), isPresented: $showDiscardAlert) {
            Button(L10n.t("放弃", "Discard"), role: .destructive) { dismiss() }
            Button(L10n.t("继续编辑", "Keep editing"), role: .cancel) {}
        } message: {
            Text(L10n.t("你的资料修改尚未保存。", "Your profile changes haven't been saved yet."))
        }
    }

    private func sectionTitle(_ text: String, palette p: RokBotPalette) -> some View {
        Text(text)
            .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
            .foregroundStyle(p.textSecondary)
            .padding(.leading, 6)
            .padding(.top, 2)
    }
}

// MARK: - Unified 3-Tab Avatar Editor Sheet (1:1 r7-android-avatar-edit.png)

private enum DraftAvatarImage {
    case existing
    case cleared
    case newImage(pngBase64: String, preview: UIImage)
}

private struct BotAvatarEditorSheet: View {
    let agent: AgentSummary
    @Bindable var session: AppSessionViewModel
    @Bindable var vm: BotDetailViewModel
    let initialTab: AvatarEditorTab

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    private let savedStyle: BotAvatarStyle
    private let savedShape: BotAvatarShapeKind
    private let savedColorId: String
    private let hasSavedCustomPhoto: Bool

    @State private var activeTab: AvatarEditorTab
    @State private var draftStyle: BotAvatarStyle
    @State private var draftShape: BotAvatarShapeKind
    @State private var draftColorId: String
    @State private var draftImage: DraftAvatarImage = .existing

    @State private var isSaving = false
    @State private var isGenerating = false
    @State private var showDiscardAlert = false

    // Upload / Camera -> AdjustPhotoSheet state
    @State private var photoPickerItem: PhotosPickerItem? = nil
    @State private var showPhotoPicker = false
    @State private var showCameraPicker = false
    @State private var pendingCropImage: UIImage? = nil
    @State private var showAdjustPhotoSheet = false
    @State private var uploadErrorMessage: String? = nil

    // AI Generate state
    @State private var prompt: String = ""
    @State private var generateError: String? = nil
    @State private var hasGeneratedOnce: Bool = false

    // 14 canonical organic shapes in 4 + 5 + 5 centered grid (1:1 r7-android-avatar-edit.png)
    private static let shapeRows: [[BotAvatarShapeKind]] = [
        [.blob, .cloud, .square, .sparkle],
        [.clover, .heart, .flower, .teardrop, .tablet],
        [.wedge, .house, .star, .hex, .tile],
    ]

    // 12 canonical color swatches in 2 x 6 grid backed by AvatarHelpers.allPalette
    private static let colorRows: [[AvatarColorSwatch]] = [
        Array(AvatarHelpers.allPalette.prefix(6)),
        Array(AvatarHelpers.allPalette.dropFirst(6).prefix(6)),
    ]

    private static var generatePresets: [(label: String, prompt: String)] {
        if L10n.isChinese {
            return [
                ("赛博工程师", "赛博工程师，霓虹蓝紫光影，极简头像"),
                ("星空猫咪", "星空猫咪，柔和夜空星云背景，可爱扁平插画"),
                ("温暖柴犬", "温暖柴犬，暖橙阳光配色，圆润现代图标"),
                ("极简几何", "极简几何，清新高级渐变立体图形"),
            ]
        } else {
            return [
                ("Cyber Engineer", "Cyber engineer portrait, neon blue violet lighting, clean avatar"),
                ("Starry Cat", "Starry cat in soft nebula night sky, cute modern flat illustration"),
                ("Warm Shiba", "Warm shiba inu dog, sunny amber palette, clean rounded emblem"),
                ("Minimal Geo", "Minimal geometric 3D gradient emblem, crisp modern avatar"),
            ]
        }
    }

    init(
        agent: AgentSummary,
        session: AppSessionViewModel,
        vm: BotDetailViewModel,
        initialTab: AvatarEditorTab
    ) {
        self.agent = agent
        self.session = session
        self.vm = vm
        self.initialTab = initialTab

        let hasPhoto = (agent.avatarUrl?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            || (agent.avatarDataUrl?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
            || (agent.avatarVersion.map { let v = $0.trimmingCharacters(in: .whitespacesAndNewlines); return !v.isEmpty && v != "0" && v.lowercased() != "null" } ?? false)
        self.hasSavedCustomPhoto = hasPhoto

        let resolvedStyle = session.resolvedAvatarStyle(for: agent)
        let resolvedShape = BotAvatarShapeKind.from(agent.avatarShape)
        let resolvedColorId = Self.resolveInitialColorId(agent: agent)

        self.savedStyle = resolvedStyle
        self.savedShape = resolvedShape
        self.savedColorId = resolvedColorId

        let tabs: [AvatarEditorTab] = agent.isGroup ? [.generate, .upload] : [.bot, .generate, .upload]
        let defaultTab: AvatarEditorTab
        if tabs.contains(initialTab) {
            defaultTab = initialTab
        } else {
            defaultTab = (agent.isGroup || hasPhoto) ? .upload : .bot
        }

        _activeTab = State(initialValue: defaultTab)
        _draftStyle = State(initialValue: resolvedStyle)
        _draftShape = State(initialValue: resolvedShape)
        _draftColorId = State(initialValue: resolvedColorId)
    }

    private static func resolveInitialColorId(agent: AgentSummary) -> String {
        if let hit = AvatarHelpers.canonicalColorId(agent.avatarColor) {
            return hit
        }
        let fallbackHex: String = {
            let vibrant = ["#1084FE", "#9159FE", "#00BCA6", "#FF6700", "#FF309B", "#00C972", "#FF263C"]
            guard !agent.id.isEmpty else { return vibrant[0] }
            var hash: UInt64 = 14695981039346656037
            for byte in agent.id.utf8 {
                hash ^= UInt64(byte)
                hash &*= 1099511628211
            }
            return vibrant[Int(hash % UInt64(vibrant.count))]
        }()
        return AvatarHelpers.canonicalColorId(fallbackHex) ?? "blue"
    }

    private var availableTabs: [AvatarEditorTab] {
        agent.isGroup ? [.generate, .upload] : [.bot, .generate, .upload]
    }

    private var draftSwatch: AvatarColorSwatch {
        AvatarHelpers.swatch(for: draftColorId) ?? AvatarHelpers.allPalette.first(where: { $0.id == "blue" }) ?? AvatarHelpers.allPalette[0]
    }

    private var draftAccentHex: String {
        scheme == .dark ? draftSwatch.darkHex : draftSwatch.hex
    }

    private var appearanceChanged: Bool {
        !agent.isGroup && (draftStyle != savedStyle || draftShape != savedShape || draftColorId != savedColorId)
    }

    private var imageChanged: Bool {
        switch draftImage {
        case .newImage: return true
        case .cleared: return hasSavedCustomPhoto
        case .existing: return false
        }
    }

    private var isDirty: Bool {
        appearanceChanged || imageChanged
    }

    private var isBusy: Bool {
        isSaving || isGenerating
    }

    private var isAlreadyDefaultBot: Bool {
        if case .newImage = draftImage { return false }
        return !agent.isGroup
            && !hasSavedCustomPhoto
            && draftStyle == BotAvatarStyle.defaultStyle
            && draftShape == .blob
            && draftColorId == "blue"
    }

    private var hasAnyCustomImage: Bool {
        switch draftImage {
        case .newImage: return true
        case .existing: return hasSavedCustomPhoto
        case .cleared: return false
        }
    }

    private func requestClose() {
        guard !isBusy else { return }
        if isDirty {
            showDiscardAlert = true
        } else {
            dismiss()
        }
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)

        VStack(spacing: 0) {
            // Top bar: [ < Back | "Avatar" | Done ]
            ZStack {
                HStack {
                    CircleIconButton(systemName: "chevron.left", accessibilityLabel: L10n.t("返回", "Back")) {
                        requestClose()
                    }
                    Spacer()
                    Button {
                        Task { await commitChanges() }
                    } label: {
                        Group {
                            if isSaving {
                                ProgressView().tint(p.accentText)
                            } else {
                                Text(L10n.t("完成", "Done"))
                                    .font(.system(size: 15, weight: .semibold))
                                    .foregroundStyle(isDirty ? p.accentText : p.accentText.opacity(0.75))
                            }
                        }
                        .padding(.horizontal, 20)
                        .frame(height: 38)
                        .background(isDirty ? p.accent : p.accent.opacity(0.30))
                        .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(!isDirty || isBusy)
                }

                Text(L10n.t("头像", "Avatar"))
                    .font(.system(size: 18, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
            }
            .padding(.horizontal, RokBotPad.headerHorizontal)
            .padding(.vertical, RokBotPad.headerVertical)

            ScrollView {
                VStack(spacing: 22) {
                    // Centered RokBotSegmentedTabs: Bot | Generate | Upload
                    RokBotSegmentedTabs(
                        options: availableTabs.map { RokBotSegmentedTabOption(value: $0, label: tabLabel($0)) },
                        selection: $activeTab
                    )
                    .frame(maxWidth: 320)
                    .disabled(isBusy)
                    .padding(.top, 4)

                    // Centered 104pt Live Hero Preview Stage with animated crossfade
                    heroPreviewStage(palette: p)
                        .animation(.easeInOut(duration: 0.22), value: "\(draftStyle.rawValue)-\(draftShape.rawValue)-\(draftColorId)")

                    // Active Tab Pane
                    Group {
                        switch activeTab {
                        case .bot:
                            botOrganicPane(palette: p)
                        case .generate:
                            generatePane(palette: p)
                        case .upload:
                            uploadPane(palette: p)
                        }
                    }

                    // Group Reset Action below active pane
                    if agent.isGroup {
                        Button {
                            RokBotHaptics.tick()
                            draftImage = .cleared
                        } label: {
                            Text(L10n.t("恢复成员拼接头像", "Reset to members' avatars"))
                                .font(.system(size: 14, weight: .medium))
                                .foregroundStyle((hasAnyCustomImage && !isBusy) ? p.textPrimary : p.textMuted)
                        }
                        .buttonStyle(.plain)
                        .disabled(!hasAnyCustomImage || isBusy)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.bottom, 32)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .background(p.bgSidebar.ignoresSafeArea())
        .photosPicker(isPresented: $showPhotoPicker, selection: $photoPickerItem, matching: .images)
        .onChange(of: photoPickerItem) { _, newItem in
            guard let newItem else { return }
            Task { await loadPickedPhoto(newItem) }
        }
        .sheet(isPresented: $showCameraPicker) {
            CameraCapturePicker(
                onPicked: { image in
                    showCameraPicker = false
                    pendingCropImage = image
                    showAdjustPhotoSheet = true
                },
                onCancel: {
                    showCameraPicker = false
                }
            )
            .ignoresSafeArea()
        }
        .sheet(isPresented: $showAdjustPhotoSheet) {
            AdjustPhotoSheet(
                title: L10n.t("调整头像", "Adjust Photo"),
                initialImage: pendingCropImage,
                onConfirm: { pngBase64, croppedImage in
                    draftImage = .newImage(pngBase64: pngBase64, preview: croppedImage)
                    uploadErrorMessage = nil
                    pendingCropImage = nil
                    showAdjustPhotoSheet = false
                },
                onCancel: {
                    pendingCropImage = nil
                    showAdjustPhotoSheet = false
                }
            )
        }
        .alert(L10n.t("放弃未保存的更改？", "Discard changes?"), isPresented: $showDiscardAlert) {
            Button(L10n.t("放弃", "Discard"), role: .destructive) { dismiss() }
            Button(L10n.t("继续编辑", "Keep editing"), role: .cancel) {}
        } message: {
            Text(L10n.t("你的头像修改尚未保存，离开后将不会生效。", "Your avatar changes haven't been saved yet."))
        }
    }

    private func tabLabel(_ tab: AvatarEditorTab) -> String {
        switch tab {
        case .bot: return L10n.t("形象", "Bot")
        case .generate: return L10n.t("生成", "Generate")
        case .upload: return L10n.t("上传", "Upload")
        }
    }

    // MARK: - 104pt Hero Preview Stage

    @ViewBuilder
    private func heroPreviewStage(palette p: RokBotPalette) -> some View {
        let stageSize: CGFloat = 104
        let clipShape = BotAvatarClipShape(kind: draftShape)

        ZStack {
            if isGenerating {
                Circle()
                    .fill(p.bgSurface2)
                    .frame(width: stageSize, height: stageSize)
                ProgressView()
                    .tint(p.textPrimary)
            } else {
                switch draftImage {
                case .newImage(_, let preview):
                    if agent.isGroup {
                        Image(uiImage: preview)
                            .resizable()
                            .scaledToFill()
                            .frame(width: stageSize, height: stageSize)
                            .clipShape(Circle())
                    } else {
                        Image(uiImage: preview)
                            .resizable()
                            .scaledToFill()
                            .frame(width: stageSize, height: stageSize)
                            .clipShape(clipShape)
                    }

                case .existing:
                    if hasSavedCustomPhoto {
                        AgentAvatarView(
                            agent: agent,
                            members: session.home.memberAvatars(for: agent),
                            size: stageSize,
                            styleOverride: draftStyle,
                            globalStyle: session.globalAvatarStyle,
                            http: session.http
                        )
                    } else if agent.isGroup {
                        GroupLivingMosaicView(
                            members: session.home.memberAvatars(for: agent),
                            globalStyle: session.globalAvatarStyle,
                            size: stageSize
                        )
                    } else {
                        RokBotLivingAvatar(
                            style: draftStyle,
                            seed: agent.id,
                            name: agent.name,
                            shape: draftShape.rawValue,
                            accentHex: draftAccentHex,
                            size: stageSize,
                            isActive: true
                        )
                        .id("live-\(draftStyle.rawValue)-\(draftShape.rawValue)-\(draftColorId)")
                        .transition(.opacity)
                    }

                case .cleared:
                    if agent.isGroup {
                        GroupLivingMosaicView(
                            members: session.home.memberAvatars(for: agent),
                            globalStyle: session.globalAvatarStyle,
                            size: stageSize
                        )
                    } else {
                        RokBotLivingAvatar(
                            style: draftStyle,
                            seed: agent.id,
                            name: agent.name,
                            shape: draftShape.rawValue,
                            accentHex: draftAccentHex,
                            size: stageSize,
                            isActive: true
                        )
                        .id("cleared-\(draftStyle.rawValue)-\(draftShape.rawValue)-\(draftColorId)")
                        .transition(.opacity)
                    }
                }
            }
        }
        .frame(width: stageSize, height: stageSize)
    }

    // MARK: - Bot Tab (5 Living Styles + 14 Shapes 4+5+5 + 12 Swatches 2x6 + Reset)

    private func botOrganicPane(palette p: RokBotPalette) -> some View {
        RokBotCardGroup {
            VStack(spacing: 16) {
                // 5 Living Styles Horizontal Strip (`orb` #1 official default!)
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(RokBotAvatarStyles.all) { st in
                            let selected = st == draftStyle
                            Button {
                                RokBotHaptics.tick()
                                withAnimation(.easeInOut(duration: 0.22)) {
                                    draftStyle = st
                                    draftImage = .cleared
                                }
                            } label: {
                                HStack(spacing: 6) {
                                    RokBotLivingAvatar(
                                        style: st,
                                        seed: "chip-\(st.rawValue)",
                                        name: st.nameEn,
                                        shape: draftShape.rawValue,
                                        accentHex: draftAccentHex,
                                        size: 22,
                                        isActive: selected
                                    )
                                    Text(L10n.isChinese ? st.nameZh : st.nameEn)
                                        .font(.system(size: 12.5, weight: selected ? .semibold : .regular))
                                        .foregroundStyle(selected ? p.textPrimary : p.textSecondary)
                                }
                                .padding(.leading, 6)
                                .padding(.trailing, 11)
                                .padding(.vertical, 5)
                                .background(selected ? p.bgSurface2 : Color.clear)
                                .clipShape(Capsule())
                                .overlay(
                                    Capsule().stroke(
                                        selected ? p.textPrimary.opacity(0.45) : p.border,
                                        lineWidth: selected ? 1.5 : 1
                                    )
                                )
                            }
                            .buttonStyle(.plain)
                            .disabled(isBusy)
                        }
                    }
                    .padding(.horizontal, 14)
                }

                // 14 Canonical Organic Shapes in 4 + 5 + 5 centered grid
                VStack(spacing: 10) {
                    ForEach(Array(Self.shapeRows.enumerated()), id: \.offset) { _, row in
                        HStack(spacing: 12) {
                            ForEach(row) { shapeKind in
                                let selected = draftShape == shapeKind
                                Button {
                                    RokBotHaptics.tick()
                                    withAnimation(.easeInOut(duration: 0.22)) {
                                        draftShape = shapeKind
                                        draftImage = .cleared
                                    }
                                } label: {
                                    RokBotLivingAvatar(
                                        style: draftStyle,
                                        seed: "shape-\(shapeKind.rawValue)",
                                        name: shapeKind.label,
                                        shape: shapeKind.rawValue,
                                        accentHex: draftAccentHex,
                                        size: 38,
                                        isActive: false
                                    )
                                    .frame(width: 50, height: 50)
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 16, style: .continuous)
                                            .stroke(selected ? p.textMuted.opacity(0.65) : Color.clear, lineWidth: 2)
                                    )
                                }
                                .buttonStyle(.plain)
                                .disabled(isBusy)
                                .accessibilityLabel(shapeKind.label)
                            }
                        }
                        .frame(maxWidth: .infinity)
                    }
                }
                .padding(.horizontal, 12)

                // 12 Canonical Color Swatches in 2 x 6 grid
                VStack(spacing: 10) {
                    ForEach(Array(Self.colorRows.enumerated()), id: \.offset) { _, row in
                        HStack {
                            ForEach(Array(row.enumerated()), id: \.element.id) { idx, swatch in
                                if idx > 0 { Spacer(minLength: 0) }
                                colorSwatchButton(swatch: swatch, palette: p)
                            }
                        }
                    }
                }
                .padding(.horizontal, 14)

                // Hairline divider + Reset to default
                VStack(spacing: 0) {
                    Rectangle()
                        .fill(p.border)
                        .frame(height: RokBotSize.divider)
                        .padding(.horizontal, 16)

                    Button {
                        RokBotHaptics.tick()
                        draftStyle = BotAvatarStyle.defaultStyle
                        draftShape = .blob
                        draftColorId = "blue"
                        draftImage = .cleared
                    } label: {
                        HStack {
                            Text(L10n.t("恢复默认", "Reset to default"))
                                .font(.system(size: 16))
                                .foregroundStyle(p.textPrimary)
                            Spacer()
                        }
                        .padding(.horizontal, 18)
                        .frame(minHeight: 50)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .disabled(isBusy || isAlreadyDefaultBot)
                    .opacity((!isBusy && !isAlreadyDefaultBot) ? 1.0 : 0.38)
                }
            }
            .padding(.top, 14)
            .padding(.bottom, 4)
        }
    }

    private func colorSwatchButton(swatch: AvatarColorSwatch, palette p: RokBotPalette) -> some View {
        let selected = draftColorId == swatch.id
        let fill = scheme == .dark ? swatch.darkColor : swatch.color
        let isLightFill = (swatch.id == "yellow") || (swatch.id == "black" && scheme == .dark)
        let checkTint: Color = isLightFill ? .black : .white

        return Button {
            RokBotHaptics.tick()
            withAnimation(.easeInOut(duration: 0.22)) {
                draftColorId = swatch.id
                draftImage = .cleared
            }
        } label: {
            ZStack {
                if selected {
                    Circle()
                        .stroke(p.textMuted.opacity(0.72), lineWidth: 2)
                        .frame(width: 38, height: 38)
                }
                Circle()
                    .fill(fill)
                    .frame(width: 28, height: 28)
                    .overlay(
                        Circle().stroke(
                            (swatch.id == "black" && scheme == .dark) ? p.border : Color.clear,
                            lineWidth: 1
                        )
                    )
                if selected {
                    Image(systemName: "checkmark")
                        .font(.system(size: 13, weight: .bold))
                        .foregroundStyle(checkTint)
                }
            }
            .frame(width: 44, height: 44)
            .contentShape(Circle())
        }
        .buttonStyle(.plain)
        .disabled(isBusy)
        .accessibilityLabel(L10n.isChinese ? swatch.labelZh : swatch.labelEn)
    }

    // MARK: - Generate Tab

    private func generatePane(palette p: RokBotPalette) -> some View {
        let cleanPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        let canGenerate = !cleanPrompt.isEmpty && !isGenerating && !isSaving
        let useSecondaryStyle = hasGeneratedOnce && !isGenerating

        return VStack(alignment: .leading, spacing: 12) {
            ZStack(alignment: .topLeading) {
                RoundedRectangle(cornerRadius: 20, style: .continuous)
                    .fill(p.bgSurface2)
                if prompt.isEmpty {
                    Text(L10n.t("描述你想要的头像…", "Describe your avatar…"))
                        .font(.system(size: 15))
                        .foregroundStyle(p.textMuted)
                        .padding(.horizontal, 16)
                        .padding(.vertical, 14)
                        .allowsHitTesting(false)
                }
                TextEditor(text: Binding(
                    get: { prompt },
                    set: {
                        prompt = String($0.prefix(500))
                        if generateError != nil { generateError = nil }
                    }
                ))
                .font(.system(size: 15))
                .foregroundStyle(p.textPrimary)
                .scrollContentBackground(.hidden)
                .disabled(isBusy)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
            }
            .frame(minHeight: 112, maxHeight: 150)

            // 4 Quick Preset Chips
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    ForEach(Self.generatePresets, id: \.label) { preset in
                        let active = cleanPrompt == preset.prompt
                        Button {
                            RokBotHaptics.tick()
                            prompt = preset.prompt
                            generateError = nil
                        } label: {
                            Text(preset.label)
                                .font(.system(size: 13, weight: active ? .semibold : .regular))
                                .foregroundStyle(active ? p.accentText : p.textPrimary)
                                .padding(.horizontal, 13)
                                .padding(.vertical, 7)
                                .background(active ? p.accent : p.bgCard)
                                .clipShape(Capsule())
                                .overlay(Capsule().stroke(active ? p.accent : p.border, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                        .disabled(isBusy)
                    }
                }
            }

            if let generateError {
                Text(generateError)
                    .font(.system(size: 13))
                    .foregroundStyle(p.danger)
                    .padding(.horizontal, 4)
            }

            // Full-width Generate / Try again button
            Button {
                Task { await runAiGeneration() }
            } label: {
                HStack(spacing: 8) {
                    if isGenerating {
                        ProgressView().tint(p.textMuted)
                        Text(L10n.t("生成中…", "Generating…"))
                            .font(.system(size: 16, weight: .medium))
                            .foregroundStyle(p.textMuted)
                    } else {
                        Text(hasGeneratedOnce ? L10n.t("换一张", "Try again") : L10n.t("生成", "Generate"))
                            .font(.system(size: 16, weight: .medium))
                            .foregroundStyle(
                                canGenerate
                                    ? (useSecondaryStyle ? p.textPrimary : p.accentText)
                                    : p.textMuted
                            )
                    }
                }
                .frame(maxWidth: .infinity)
                .frame(height: 50)
                .background(
                    canGenerate
                        ? (useSecondaryStyle ? p.bgSurface2 : p.accent)
                        : p.bgSurface2
                )
                .clipShape(Capsule())
            }
            .buttonStyle(.plain)
            .disabled(!canGenerate)
        }
    }

    // MARK: - Upload Tab

    private func uploadPane(palette p: RokBotPalette) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            RokBotCardGroup {
                Button {
                    RokBotHaptics.lightClick()
                    uploadErrorMessage = nil
                    showPhotoPicker = true
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "photo")
                            .font(.system(size: 17))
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
                .disabled(isBusy)

                RokBotDivider()

                Button {
                    RokBotHaptics.lightClick()
                    uploadErrorMessage = nil
                    if UIImagePickerController.isSourceTypeAvailable(.camera) {
                        showCameraPicker = true
                    } else {
                        RokBotHaptics.reject()
                        uploadErrorMessage = L10n.t("此设备没有可用相机（请在真机上拍照或从相册选择）", "No camera available on this device. Choose from Photos instead.")
                        session.showToast(L10n.t("此设备没有可用相机", "No camera available on this device"))
                    }
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: "camera")
                            .font(.system(size: 17))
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
                .disabled(isBusy)
            }

            if let uploadErrorMessage {
                Text(uploadErrorMessage)
                    .font(.system(size: 13))
                    .foregroundStyle(p.danger)
                    .padding(.horizontal, 8)
            }

            Text(L10n.t("支持最大 25 MB 的图片，选择后可裁剪调整。", "Images up to 25 MB. You can crop it next."))
                .font(.system(size: 13))
                .foregroundStyle(p.textMuted)
                .padding(.horizontal, 8)
        }
    }

    // MARK: - Actions

    private func loadPickedPhoto(_ item: PhotosPickerItem) async {
        defer { photoPickerItem = nil }
        uploadErrorMessage = nil
        guard let data = try? await item.loadTransferable(type: Data.self) else {
            RokBotHaptics.reject()
            uploadErrorMessage = L10n.t("无法打开此图片，请重新选择", "Couldn't open this photo. Choose another.")
            return
        }
        if data.count > AvatarCropMath.maxSourceBytes {
            RokBotHaptics.reject()
            uploadErrorMessage = L10n.t("请选择小于 25 MB 的图片", "Choose a photo under 25 MB.")
            return
        }
        guard let img = UIImage(data: data) else {
            RokBotHaptics.reject()
            uploadErrorMessage = L10n.t("无法解析此图片，请重新选择", "Couldn't open this photo. Choose another.")
            return
        }
        pendingCropImage = img
        showAdjustPhotoSheet = true
    }

    private func runAiGeneration() async {
        let cleanPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanPrompt.isEmpty, !isGenerating, !isSaving else { return }
        isGenerating = true
        generateError = nil
        defer { isGenerating = false }

        do {
            let resp = try await vm.generateAvatarDetailed(prompt: cleanPrompt)
            if let raw = resp.resolvedImageBase64, !raw.isEmpty {
                let b64 = raw.firstIndex(of: ",").map { String(raw[raw.index(after: $0)...]) } ?? raw
                guard let data = Data(base64Encoded: b64), let rawImg = UIImage(data: data) else {
                    RokBotHaptics.reject()
                    generateError = L10n.t("生成的图像数据无法解析，请重试。", "Generated image could not be decoded. Try again.")
                    return
                }
                // Center-crop to 256x256 square PNG matching Android 1:1
                let rendered = AdjustPhotoSheet.renderSquareAvatarPNG(
                    source: rawImg,
                    zoom: 1.0,
                    offset: .zero,
                    viewportSize: 272,
                    outputSize: AvatarCropMath.outputSizePx
                )
                switch rendered {
                case .success(let (normB64, squareImg)):
                    RokBotHaptics.confirm()
                    hasGeneratedOnce = true
                    generateError = nil
                    draftImage = .newImage(pngBase64: normB64, preview: squareImg)
                case .failure:
                    RokBotHaptics.confirm()
                    hasGeneratedOnce = true
                    generateError = nil
                    draftImage = .newImage(pngBase64: b64, preview: rawImg)
                }
            } else {
                RokBotHaptics.reject()
                generateError = Self.classifyResponseError(resp)
            }
        } catch {
            RokBotHaptics.reject()
            generateError = Self.classifyThrowableError(error)
        }
    }

    private func commitChanges() async {
        guard isDirty, !isBusy else { return }
        isSaving = true
        defer { isSaving = false }

        do {
            switch draftImage {
            case .newImage(let pngBase64, _):
                await AvatarImageCache.shared.clear(for: agent.id)
                try await vm.uploadAvatar(pngBase64: pngBase64)
                if appearanceChanged {
                    try await vm.saveAppearance(
                        avatarStyle: draftStyle,
                        avatarShape: draftShape.rawValue,
                        avatarColor: draftColorId
                    )
                }
            case .cleared:
                if hasSavedCustomPhoto {
                    await AvatarImageCache.shared.clear(for: agent.id)
                    try await vm.clearAvatar()
                }
                if !agent.isGroup {
                    try await vm.saveAppearance(
                        avatarStyle: draftStyle,
                        avatarShape: draftShape.rawValue,
                        avatarColor: draftColorId
                    )
                }
            case .existing:
                if appearanceChanged {
                    try await vm.saveAppearance(
                        avatarStyle: draftStyle,
                        avatarShape: draftShape.rawValue,
                        avatarColor: draftColorId
                    )
                }
            }
            RokBotHaptics.confirm()
            dismiss()
        } catch {
            RokBotHaptics.reject()
            session.showToast(L10n.t("头像保存失败：\(error.localizedDescription)", "Couldn't save avatar: \(error.localizedDescription)"))
        }
    }

    private static func classifyResponseError(_ resp: AvatarGenerateResponse) -> String {
        let parsed = resp.parsedError
        let verbatim = resp.errorMessage?.trimmingCharacters(in: .whitespacesAndNewlines)
        let nonEmptyVerbatim = (verbatim?.isEmpty == false) ? verbatim : nil
        let statusCode = parsed?.providerStatusCode
        let code = (parsed?.code ?? "").lowercased()

        if resp.isModelRestricted || code.contains("not-configured") || code.contains("not_configured") {
            return nonEmptyVerbatim ?? L10n.t(
                "尚未配置图片生成模型，请在 Host 管理后台的媒体服务中设置默认生图模型。",
                "Image generation is not configured. Set a default image model under Media services in the Host admin."
            )
        }
        if resp.isContentSafetyBlocked || code.contains("safety") || code.contains("policy") {
            return L10n.t(
                "图片服务根据内容安全策略拒绝了此描述，请换一种表达再试。",
                "The image provider declined this description under its content policy. Try describing the look in your own words."
            )
        }
        if statusCode == 429 || statusCode == 503 || code.contains("busy") || code.contains("unavailable") {
            return L10n.t(
                "图片生成服务暂时繁忙，请稍后再试。",
                "The image provider isn't available right now. Try again in a moment."
            )
        }
        if statusCode == 400 || code.contains("rejected") {
            return nonEmptyVerbatim ?? L10n.t(
                "图片服务未能接受此描述，请调整描述后重试。",
                "The image provider rejected this description. Try rewording it."
            )
        }
        return nonEmptyVerbatim ?? L10n.t("头像生成失败，请重试。", "Couldn't generate an avatar. Try again.")
    }

    private static func classifyThrowableError(_ err: Error) -> String {
        if let urlErr = err as? URLError, urlErr.code == .timedOut {
            return L10n.t("头像生成超时，请稍后再试。", "Avatar generation timed out. Try again later.")
        }
        if let rokErr = err as? RokBotError, let code = rokErr.statusCode {
            if code == 429 || code == 503 {
                return L10n.t("图片生成服务暂时繁忙，请稍后再试。", "The image provider isn't available right now. Try again in a moment.")
            }
            if code == 504 {
                return L10n.t("头像生成超时，请稍后再试。", "Avatar generation timed out. Try again later.")
            }
        }
        let msg = err.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
        return msg.isEmpty ? L10n.t("头像生成失败，请重试。", "Couldn't generate an avatar. Try again.") : msg
    }
}

// MARK: - Usage, Task Progress & Proactive Detail Sheets

private struct BotUsageSheet: View {
    let session: AppSessionViewModel
    var agentId: String? = nil
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        UsageReportView(
            session: session,
            initialAgentId: agentId,
            onDismiss: { dismiss() }
        )
    }
}

private struct BotTaskProgressSheet: View {
    let agent: AgentSummary
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let prog = agent.activeProgress {
                        RokBotCardGroup {
                            VStack(alignment: .leading, spacing: 8) {
                                HStack {
                                    Text(prog.cardTitle)
                                        .font(.system(size: 17, weight: .semibold))
                                        .foregroundStyle(p.textPrimary)
                                    Spacer()
                                    if let phase = prog.phase, !phase.isEmpty {
                                        Text(phase.uppercased())
                                            .font(.system(size: 11, weight: .bold))
                                            .foregroundStyle(p.textPrimary)
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 3)
                                            .background(p.bgSurface2)
                                            .clipShape(Capsule())
                                    } else if prog.total > 0 {
                                        Text("\(prog.done)/\(prog.total)")
                                            .font(.system(size: 11, weight: .bold, design: .monospaced))
                                            .foregroundStyle(p.textPrimary)
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 3)
                                            .background(p.bgSurface2)
                                            .clipShape(Capsule())
                                    }
                                }
                                if let summary = prog.summary, !summary.isEmpty {
                                    Text(summary)
                                        .font(.system(size: 14))
                                        .foregroundStyle(p.textSecondary)
                                }
                                if prog.lane != nil || prog.workerModel != nil || prog.touchedFilesCount > 0 || prog.lastVerificationPassed != nil {
                                    HStack(spacing: 8) {
                                        if let lane = prog.lane {
                                            Text(lane == "worker" ? L10n.t("后台子线程 · 主聊可用", "Background · Chat ready") : (lane == "hybrid" ? L10n.t("主聊 + 后台", "Main + Bg") : L10n.t("主聊", "Main")))
                                                .font(.system(size: 11, weight: .medium))
                                                .foregroundStyle(p.accent)
                                        }
                                        if let model = prog.workerModel, !model.isEmpty {
                                            Text(model)
                                                .font(.system(size: 11, design: .monospaced))
                                                .foregroundStyle(p.textSecondary)
                                        }
                                        if prog.touchedFilesCount > 0 {
                                            Text(L10n.t("\(prog.touchedFilesCount) 个文件", "\(prog.touchedFilesCount) files"))
                                                .font(.system(size: 11))
                                                .foregroundStyle(p.textSecondary)
                                        }
                                        if let passed = prog.lastVerificationPassed {
                                            Text(passed ? L10n.t("验证通过", "Verified") : L10n.t("验证失败", "Check failed"))
                                                .font(.system(size: 11, weight: .medium))
                                                .foregroundStyle(passed ? p.success : p.danger)
                                        }
                                    }
                                }
                            }
                            .padding(16)
                        }

                        if !prog.steps.isEmpty {
                            RokBotCardGroup {
                                ForEach(Array(prog.steps.enumerated()), id: \.element.id) { idx, step in
                                    if idx > 0 { RokBotDivider() }
                                    HStack(spacing: 12) {
                                        Image(systemName: stepIcon(step.status))
                                            .foregroundStyle(stepColor(step.status, palette: p))
                                        Text(step.title)
                                            .font(.system(size: 15))
                                            .foregroundStyle(p.textPrimary)
                                        Spacer()
                                    }
                                    .padding(.horizontal, 16)
                                    .padding(.vertical, 12)
                                }
                            }
                        }
                    } else {
                        ContentUnavailableView(
                            L10n.t("暂无进行中的任务", "No active tasks"),
                            systemImage: "checklist",
                            description: Text(L10n.t("当 Bot 执行多步任务或后台工作时，进度将显示在这里。", "Progress will appear here while this Bot runs multi-step or background tasks."))
                        )
                        .padding(.top, 40)
                    }
                }
                .padding(16)
            }
            .background(p.bgSidebar.ignoresSafeArea())
            .navigationTitle(L10n.t("任务进度", "Task Progress"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L10n.t("关闭", "Close")) { dismiss() } }
            }
        }
    }

    private func stepIcon(_ status: String) -> String {
        switch status.lowercased() {
        case "done", "completed": return "checkmark.circle.fill"
        case "in_progress", "running": return "arrow.triangle.2.circlepath.circle.fill"
        case "failed", "error": return "xmark.circle.fill"
        default: return "circle"
        }
    }

    private func stepColor(_ status: String, palette p: RokBotPalette) -> Color {
        switch status.lowercased() {
        case "done", "completed": return p.success
        case "in_progress", "running": return p.textPrimary
        case "failed", "error": return p.danger
        default: return p.textMuted
        }
    }
}

private struct BotProactiveSettingsSheet: View {
    let agentId: String
    let session: AppSessionViewModel
    @Environment(\.dismiss) private var dismiss
    @State private var enabled = false
    @State private var isSaving = false
    @State private var errorMessage: String?

    var body: some View {
        NavigationStack {
            Form {
                if let errorMessage {
                    Text(errorMessage).foregroundStyle(.red).font(.caption)
                }
                Toggle(L10n.t("启用主动互动", "Enable proactive interaction"), isOn: Binding(
                    get: { enabled },
                    set: { next in
                        let prev = enabled
                        enabled = next
                        isSaving = true
                        errorMessage = nil
                        Task {
                            do {
                                _ = try await session.http.sendJSON(
                                    "PUT",
                                    path: "/local/proactive/settings",
                                    body: .object(["enabled": .bool(next), "agentId": .string(agentId)])
                                )
                                RokBotHaptics.confirm()
                            } catch {
                                enabled = prev
                                RokBotHaptics.reject()
                                errorMessage = error.localizedDescription
                            }
                            isSaving = false
                        }
                    }
                ))
                .toggleStyle(RokBotMonochromeToggleStyle())
                .disabled(isSaving)
            }
            .navigationTitle(L10n.t("主动互动", "Proactive Interaction"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L10n.t("关闭", "Close")) { dismiss() } }
            }
            .task {
                if let res = try? await session.http.getJSON("/local/proactive/settings") {
                    enabled = res["enabled"]?.bool ?? false
                }
            }
        }
    }
}

// MARK: - Instructions, Routines (with Cron Presets), Skills, Library, Model, Members Sheets

private struct EditInstructionsSheet: View {
    let agent: AgentSummary
    let onSave: (String) async -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var text: String

    init(agent: AgentSummary, onSave: @escaping (String) async -> Void) {
        self.agent = agent
        self.onSave = onSave
        _text = State(initialValue: agent.description)
    }

    var body: some View {
        NavigationStack {
            TextEditor(text: $text)
                .padding(12)
                .navigationTitle(L10n.t("指令", "Instructions"))
                .navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button(L10n.t("取消", "Cancel")) { dismiss() } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button(L10n.t("保存", "Save")) {
                            Task { await onSave(text); dismiss() }
                        }
                    }
                }
        }
    }
}

private func routineTriggerType(for item: JSONValue) -> String {
    let raw = (item["triggerType"]?.text ?? item["schedule"]?["kind"]?.text ?? "").lowercased()
    if raw == "webhook" || raw == "event" || raw == "manual" || raw == "cron" { return raw }
    let cron = item["cron"]?.text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if raw.isEmpty && cron.isEmpty && (item["webhook"] != nil && item["webhook"]?.isNull == false) {
        return "webhook"
    }
    return "cron"
}

private struct RoutinesSheet: View {
    @Bindable var vm: BotDetailViewModel
    let session: AppSessionViewModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @State private var showEditor = false
    @State private var editingItem: JSONValue?
    @State private var navPath: [String] = []

    private var isAdminRole: Bool {
        (session.hostProfile?.user?.role ?? "").lowercased() == "admin"
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack(path: $navPath) {
            List {
                if vm.automations.isEmpty {
                    ContentUnavailableView(L10n.t("暂无例行任务", "No routines"), systemImage: "clock")
                } else {
                    ForEach(Array(vm.automations.enumerated()), id: \.offset) { _, item in
                        let id = item["id"]?.text ?? ""
                        let name = item["name"]?.text ?? "Routine"
                        let cron = item["cron"]?.text ?? ""
                        let triggerType = routineTriggerType(for: item)
                        let enabled = item["enabled"]?.bool ?? true
                        let policy = RoutineUnattendedPolicy.normalize(item["unattendedPolicy"]?.text)
                        HStack(spacing: 12) {
                            NavigationLink(value: id) {
                                VStack(alignment: .leading, spacing: 4) {
                                    HStack(spacing: 6) {
                                        Text(name)
                                            .font(.headline)
                                            .foregroundStyle(p.textPrimary)
                                        Text(enabled ? L10n.t("启用", "Active") : L10n.t("已暂停", "Paused"))
                                            .font(.system(size: 10.5, weight: .semibold))
                                            .foregroundStyle(enabled ? p.success : p.textMuted)
                                            .padding(.horizontal, 7)
                                            .padding(.vertical, 2)
                                            .background((enabled ? p.success : p.textMuted).opacity(0.14))
                                            .clipShape(Capsule())
                                        if policy != .ask {
                                            Text(policy.shortLabel(isChinese: L10n.isChinese))
                                                .font(.system(size: 10, weight: .medium))
                                                .foregroundStyle(policy == .allowAll ? p.warning : p.textSecondary)
                                                .padding(.horizontal, 6)
                                                .padding(.vertical, 2)
                                                .background((policy == .allowAll ? p.warning : p.bgSurface2).opacity(policy == .allowAll ? 0.14 : 1))
                                                .clipShape(Capsule())
                                        }
                                    }
                                    HStack(spacing: 5) {
                                        Image(systemName: routineTriggerIconName(for: triggerType))
                                            .font(.system(size: 11.5))
                                            .foregroundStyle(p.textSecondary)
                                        Text(
                                            RoutineScheduleFormatter.describeTrigger(
                                                triggerType: triggerType,
                                                cron: cron,
                                                triggerDescription: item["triggerDescription"]?.text,
                                                isChinese: L10n.isChinese
                                            )
                                        )
                                        .font(.caption)
                                        .foregroundStyle(p.textSecondary)
                                        if triggerType == "cron",
                                           enabled,
                                           let nextMs = routineNextRunAtMs(for: item),
                                           let nextText = RoutineScheduleFormatter.formatNextRun(
                                               nextRunAtMs: nextMs,
                                               isChinese: L10n.isChinese,
                                               timeZoneId: routineTimeZoneId(for: item)
                                           ) {
                                            Text("· \(L10n.t("下次", "Next")) \(nextText)")
                                                .font(.caption)
                                                .foregroundStyle(p.textMuted)
                                        }
                                    }
                                }
                            }

                            if vm.isTogglingAutomation(id) {
                                ProgressView().scaleEffect(0.75)
                            }
                            Toggle("", isOn: Binding(get: { enabled }, set: { val in
                                Task { await vm.toggleAutomation(id: id, enabled: val) }
                            }))
                            .labelsHidden()
                            .toggleStyle(RokBotMonochromeToggleStyle())
                        }
                        .swipeActions {
                            Button(L10n.t("删除", "Delete"), role: .destructive) {
                                Task { await vm.deleteAutomation(id: id) }
                            }
                        }
                    }
                }
            }
            .navigationTitle(L10n.t("例行任务", "Routines"))
            .navigationBarTitleDisplayMode(.inline)
            .navigationDestination(for: String.self) { routineId in
                RoutineDetailView(vm: vm, session: session, routineId: routineId)
                    .enableInteractivePopGesture()
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L10n.t("关闭", "Close")) { dismiss() } }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        editingItem = nil
                        showEditor = true
                    } label: {
                        Image(systemName: "plus")
                    }
                }
            }
            .sheet(isPresented: $showEditor) {
                RoutineEditorSheet(vm: vm, existing: editingItem, isAdmin: isAdminRole) { created in
                    if let newId = created["id"]?.text, !newId.isEmpty {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                            navPath.append(newId)
                        }
                    }
                }
            }
        }
    }
}

private struct RoutineDetailView: View {
    @Bindable var vm: BotDetailViewModel
    let session: AppSessionViewModel
    let routineId: String

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var credential: JSONValue? = nil
    @State private var isLoadingCred: Bool = false
    @State private var credError: String? = nil
    @State private var revealSecret: Bool = false
    @State private var revealHeader: Bool = false
    @State private var showEditor: Bool = false
    @State private var showDeleteConfirm: Bool = false
    @State private var copiedField: String? = nil
    @State private var expandedRunIds: Set<String> = []
    @State private var isTestingWebhook: Bool = false
    @State private var webhookTestResult: (ok: Bool, statusCode: Int?, latencyMs: Int?, message: String)? = nil
    @State private var showDeliveryLogs: Bool = false
    @State private var deliveryLogs: [WebhookDeliveryLog] = []
    @State private var isLoadingLogs: Bool = false
    @State private var expandedLogIds: Set<String> = []

    private var webhookId: String {
        credential?["webhookId"]?.text ?? credential?["id"]?.text ?? ""
    }

    private var item: JSONValue? {
        vm.automations.first(where: { $0["id"]?.text == routineId })
    }

    private var name: String { item?["name"]?.text ?? "Routine" }
    private var prompt: String { item?["prompt"]?.text ?? "" }
    private var cron: String { item?["cron"]?.text ?? "" }
    private var enabled: Bool { item?["enabled"]?.bool ?? true }
    private var triggerType: String { item.map(routineTriggerType(for:)) ?? "cron" }
    private var triggerDescription: String? { item?["triggerDescription"]?.text }
    private var timeZoneId: String? { item.flatMap(routineTimeZoneId(for:)) }
    private var nextRunAtMs: Int64? { item.flatMap(routineNextRunAtMs(for:)) }
    private var unattendedPolicy: RoutineUnattendedPolicy {
        RoutineUnattendedPolicy.normalize(item?["unattendedPolicy"]?.text)
    }
    private var isAdminRole: Bool {
        (session.hostProfile?.user?.role ?? "").lowercased() == "admin"
    }

    private var postURL: String {
        credential?["resolvedUrl"]?.text
            ?? credential?["url"]?.text
            ?? credential?["webhookUrl"]?.text
            ?? ""
    }

    private var secretKey: String {
        credential?["secret"]?.text ?? credential?["key"]?.text ?? ""
    }

    private var bearerHeader: String {
        if let h = credential?["header"]?.text, !h.isEmpty { return h }
        return secretKey.isEmpty ? "" : "Authorization: Bearer \(secretKey)"
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let isRunningTest = vm.runningAutomationIds.contains(routineId)
        let isToggling = vm.isTogglingAutomation(routineId)
        let runs = vm.routineRuns[routineId] ?? []
        let isLoadingRuns = vm.loadingRoutineRunsIds.contains(routineId)
        let banner = vm.routineStatusBanners[routineId]

        ScrollView {
            VStack(alignment: .leading, spacing: 16) {
                if let banner {
                    HStack(spacing: 10) {
                        Image(systemName: banner.isSuccess ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                            .font(.system(size: 16))
                            .foregroundStyle(banner.isSuccess ? p.success : p.danger)
                        Text(banner.message)
                            .font(.system(size: 13.5, weight: .medium))
                            .foregroundStyle(p.textPrimary)
                        Spacer()
                        Button {
                            vm.clearRoutineStatusBanner(id: routineId)
                        } label: {
                            Image(systemName: "xmark")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(p.textSecondary)
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background((banner.isSuccess ? p.success : p.danger).opacity(scheme == .dark ? 0.16 : 0.10))
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    .overlay(
                        RoundedRectangle(cornerRadius: 12, style: .continuous)
                            .stroke((banner.isSuccess ? p.success : p.danger).opacity(0.35), lineWidth: 1)
                    )
                    .transition(.move(edge: .top).combined(with: .opacity))
                }

                // Status card
                RokBotCardGroup {
                    HStack {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(name)
                                .font(.system(size: 18, weight: .bold))
                                .foregroundStyle(p.textPrimary)
                            Text(enabled ? L10n.t("例行任务已启用", "Routine active") : L10n.t("例行任务已暂停", "Routine paused"))
                                .font(.system(size: 13))
                                .foregroundStyle(enabled ? p.success : p.textMuted)
                        }
                        Spacer()
                        if isToggling {
                            ProgressView()
                                .scaleEffect(0.75)
                                .padding(.trailing, 4)
                        }
                        Toggle("", isOn: Binding(
                            get: { enabled },
                            set: { val in Task { await vm.toggleAutomation(id: routineId, enabled: val) } }
                        ))
                        .labelsHidden()
                        .toggleStyle(RokBotMonochromeToggleStyle())
                    }
                    .padding(14)
                }

                // 指令
                sectionTitle(L10n.t("指令", "Instructions"), palette: p)
                RokBotCardGroup {
                    Text(prompt.isEmpty ? L10n.t("无指令内容", "No prompt configured") : prompt)
                        .font(.system(size: 15))
                        .foregroundStyle(prompt.isEmpty ? p.textMuted : p.textPrimary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(14)
                }

                // 何时运行
                sectionTitle(L10n.t("何时运行", "When it runs"), palette: p)
                RokBotCardGroup {
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 10) {
                            Image(systemName: routineTriggerIconName(for: triggerType))
                                .font(.system(size: 16))
                                .foregroundStyle(p.textPrimary)
                            Text(
                                RoutineScheduleFormatter.describeTrigger(
                                    triggerType: triggerType,
                                    cron: cron,
                                    triggerDescription: triggerDescription,
                                    isChinese: L10n.isChinese
                                )
                            )
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(p.textPrimary)
                            Spacer()
                        }
                        if triggerType == "cron" {
                            if enabled,
                               let nextRunAtMs,
                               let nextFull = RoutineScheduleFormatter.formatNextRunFull(
                                   nextRunAtMs: nextRunAtMs,
                                   isChinese: L10n.isChinese,
                                   timeZoneId: timeZoneId
                               ) {
                                Text(L10n.t("下次运行：\(nextFull)", "Next run: \(nextFull)"))
                                    .font(.system(size: 13))
                                    .foregroundStyle(p.textSecondary)
                            }
                            Text(
                                L10n.t(
                                    "时区：\(timeZoneId ?? "本地") · Cron: \(cron)",
                                    "Time zone: \(timeZoneId ?? "Local") · Cron: \(cron)"
                                )
                            )
                            .font(.system(size: 11.5))
                            .foregroundStyle(p.textMuted)
                        }
                    }
                    .padding(14)
                }

                // 无人值守审批策略
                sectionTitle(L10n.t("无人值守审批策略", "Unattended Approval Policy"), palette: p)
                RokBotCardGroup {
                    VStack(alignment: .leading, spacing: 8) {
                        HStack(spacing: 8) {
                            Image(systemName: unattendedPolicy == .allowAll ? "exclamationmark.triangle.fill" : "checkmark.shield")
                                .font(.system(size: 15))
                                .foregroundStyle(unattendedPolicy == .allowAll ? p.warning : p.blueAccent)
                            Text(unattendedPolicy.label(isChinese: L10n.isChinese))
                                .font(.system(size: 14.5, weight: .semibold))
                                .foregroundStyle(p.textPrimary)
                            Spacer()
                        }
                        Text(unattendedPolicy.descriptionText(isChinese: L10n.isChinese))
                            .font(.system(size: 13))
                            .foregroundStyle(p.textSecondary)
                        if unattendedPolicy == .allowAll {
                            HStack(alignment: .top, spacing: 8) {
                                Image(systemName: "exclamationmark.triangle.fill")
                                    .font(.system(size: 13))
                                    .foregroundStyle(p.warning)
                                    .padding(.top, 2)
                                Text(L10n.t(
                                    "高危选项：运行期间将自动放行全部需审批操作（仅管理员可配置）。",
                                    "High risk: automatically approves all gated actions during unattended runs (admin-only)."
                                ))
                                .font(.system(size: 12))
                                .foregroundStyle(p.textPrimary)
                            }
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(p.warning.opacity(scheme == .dark ? 0.16 : 0.10))
                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }
                    }
                    .padding(14)
                }

                // Conditional Webhook Section ONLY when triggerType == "webhook"
                if triggerType == "webhook" {
                    sectionTitle("Webhook", palette: p)
                    RokBotCardGroup {
                        if isLoadingCred && credential == nil {
                            HStack {
                                Spacer()
                                ProgressView().padding(18)
                                Spacer()
                            }
                        } else if let credError, credential == nil {
                            VStack(alignment: .leading, spacing: 8) {
                                Text(credError)
                                    .font(.system(size: 13))
                                    .foregroundStyle(p.danger)
                                Button(L10n.t("重试获取凭据", "Retry")) {
                                    Task { await loadCredential() }
                                }
                                .font(.system(size: 13, weight: .semibold))
                            }
                            .padding(14)
                        } else {
                            VStack(spacing: 0) {
                                // POST 到
                                credentialRow(
                                    label: L10n.t("POST 到", "POST to"),
                                    value: postURL.isEmpty ? "—" : postURL,
                                    isMasked: false,
                                    revealed: true,
                                    canToggleReveal: false,
                                    copyKey: "url",
                                    rawToCopy: postURL,
                                    palette: p
                                )
                                RokBotDivider()

                                // 密钥
                                credentialRow(
                                    label: L10n.t("密钥", "Secret"),
                                    value: secretKey.isEmpty ? "—" : secretKey,
                                    isMasked: true,
                                    revealed: revealSecret,
                                    canToggleReveal: !secretKey.isEmpty,
                                    onToggleReveal: { revealSecret.toggle() },
                                    copyKey: "secret",
                                    rawToCopy: secretKey,
                                    palette: p
                                )
                                RokBotDivider()

                                // 标头
                                credentialRow(
                                    label: L10n.t("标头", "Header"),
                                    value: bearerHeader.isEmpty ? "—" : bearerHeader,
                                    isMasked: true,
                                    revealed: revealHeader,
                                    canToggleReveal: !bearerHeader.isEmpty,
                                    onToggleReveal: { revealHeader.toggle() },
                                    copyKey: "header",
                                    rawToCopy: bearerHeader,
                                    palette: p
                                )
                            }
                        }
                    }

                    Text(L10n.t(
                        "向以上地址发送 HTTP POST 请求并携带 Authorization: Bearer <密钥> 标头即可触发该例行任务。支持 JSON 请求体作为上下文；若任务处于暂停状态，Webhook 将返回 409。",
                        "Send an HTTP POST to the URL above with the Authorization: Bearer <secret> header to trigger this routine. JSON payloads are passed as context; paused routines reject with HTTP 409."
                    ))
                    .font(.system(size: 12.5))
                    .foregroundStyle(p.textSecondary)
                    .padding(.horizontal, 4)

                    if !webhookId.isEmpty {
                        VStack(alignment: .leading, spacing: 10) {
                            HStack(spacing: 10) {
                                Button {
                                    RokBotHaptics.tick()
                                    Task { await runWebhookTest() }
                                } label: {
                                    HStack(spacing: 6) {
                                        if isTestingWebhook {
                                            ProgressView().scaleEffect(0.75)
                                        } else {
                                            Image(systemName: "antenna.radiowaves.left.and.right")
                                                .font(.system(size: 13, weight: .semibold))
                                        }
                                        Text(isTestingWebhook ? L10n.t("正在测试…", "Testing…") : L10n.t("测试 Webhook", "Test Webhook"))
                                            .font(.system(size: 13.5, weight: .semibold))
                                    }
                                    .foregroundStyle(p.textPrimary)
                                    .padding(.horizontal, 14)
                                    .frame(height: 36)
                                    .background(p.bgSurface2)
                                    .clipShape(Capsule())
                                }
                                .buttonStyle(.plain)
                                .disabled(isTestingWebhook)

                                Button {
                                    RokBotHaptics.tick()
                                    withAnimation(.spring(response: 0.28, dampingFraction: 0.84)) {
                                        showDeliveryLogs.toggle()
                                    }
                                    if showDeliveryLogs {
                                        Task { await loadWebhookDeliveryLogs() }
                                    }
                                } label: {
                                    HStack(spacing: 5) {
                                        Image(systemName: "list.bullet.rectangle")
                                            .font(.system(size: 12.5, weight: .semibold))
                                        Text(L10n.t("投递日志", "Delivery Logs"))
                                            .font(.system(size: 13.5, weight: .semibold))
                                        Image(systemName: "chevron.down")
                                            .font(.system(size: 10.5, weight: .semibold))
                                            .rotationEffect(.degrees(showDeliveryLogs ? 180 : 0))
                                    }
                                    .foregroundStyle(p.textPrimary)
                                    .padding(.horizontal, 14)
                                    .frame(height: 36)
                                    .background(p.bgSurface2)
                                    .clipShape(Capsule())
                                    .overlay(Capsule().stroke(p.borderSubtle, lineWidth: 0.75))
                                }
                                .buttonStyle(.plain)

                                Spacer()
                            }

                            if let res = webhookTestResult {
                                HStack(spacing: 8) {
                                    Image(systemName: res.ok ? "checkmark.circle.fill" : "exclamationmark.triangle.fill")
                                        .font(.system(size: 14))
                                        .foregroundStyle(res.ok ? p.success : p.danger)
                                    if let code = res.statusCode {
                                        Text("HTTP \(code)")
                                            .font(.system(size: 11.5, weight: .bold, design: .monospaced))
                                            .foregroundStyle(res.ok ? p.success : p.danger)
                                    }
                                    if let ms = res.latencyMs {
                                        Text("\(ms) ms")
                                            .font(.system(size: 11.5, design: .monospaced))
                                            .foregroundStyle(p.textMuted)
                                    }
                                    Text(res.message)
                                        .font(.system(size: 12.5))
                                        .foregroundStyle(p.textPrimary)
                                        .lineLimit(2)
                                    Spacer()
                                }
                                .padding(.horizontal, 12)
                                .padding(.vertical, 9)
                                .background((res.ok ? p.success : p.danger).opacity(0.10))
                                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            }

                            if showDeliveryLogs {
                                RokBotCardGroup {
                                    VStack(spacing: 0) {
                                        HStack {
                                            Text(L10n.t("最近投递记录", "Recent Deliveries"))
                                                .font(.system(size: 12.5, weight: .semibold))
                                                .foregroundStyle(p.textSecondary)
                                            Spacer()
                                            if isLoadingLogs {
                                                ProgressView().scaleEffect(0.75)
                                            } else {
                                                Button {
                                                    RokBotHaptics.tick()
                                                    Task { await loadWebhookDeliveryLogs() }
                                                } label: {
                                                    Label(L10n.t("刷新", "Refresh"), systemImage: "arrow.clockwise")
                                                        .font(.system(size: 12, weight: .semibold))
                                                        .foregroundStyle(p.textPrimary)
                                                }
                                                .buttonStyle(.plain)
                                            }
                                        }
                                        .padding(.horizontal, 14)
                                        .padding(.vertical, 10)

                                        RokBotDivider()

                                        if deliveryLogs.isEmpty {
                                            Text(isLoadingLogs
                                                 ? L10n.t("正在加载日志…", "Loading delivery logs…")
                                                 : L10n.t("暂无投递日志", "No webhook deliveries yet"))
                                                .font(.system(size: 13))
                                                .foregroundStyle(p.textSecondary)
                                                .frame(maxWidth: .infinity, alignment: .leading)
                                                .padding(14)
                                        } else {
                                            ForEach(Array(deliveryLogs.prefix(15).enumerated()), id: \.element.id) { idx, log in
                                                if idx > 0 { RokBotDivider() }
                                                webhookLogRow(log, palette: p)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                // Action Bar: 暂停/恢复 · 测试 · 编辑 · 删除
                HStack(spacing: 10) {
                    actionButton(
                        icon: enabled ? "pause.fill" : "play.fill",
                        title: enabled ? L10n.t("暂停", "Pause") : L10n.t("恢复", "Resume"),
                        tint: p.textPrimary,
                        bg: p.bgCard,
                        palette: p
                    ) {
                        Task { await vm.toggleAutomation(id: routineId, enabled: !enabled) }
                    }

                    actionButton(
                        icon: "bolt.fill",
                        title: isRunningTest ? L10n.t("运行中", "Running") : L10n.t("测试", "Test"),
                        tint: p.textPrimary,
                        bg: p.bgCard,
                        isBusy: isRunningTest,
                        palette: p
                    ) {
                        Task { await vm.runAutomationNow(id: routineId) }
                    }

                    actionButton(
                        icon: "pencil",
                        title: L10n.t("编辑", "Edit"),
                        tint: p.textPrimary,
                        bg: p.bgCard,
                        palette: p
                    ) {
                        showEditor = true
                    }

                    actionButton(
                        icon: "trash",
                        title: L10n.t("删除", "Delete"),
                        tint: p.danger,
                        bg: p.danger.opacity(0.10),
                        palette: p
                    ) {
                        showDeleteConfirm = true
                    }
                }
                .padding(.top, 4)

                // Recent Runs History (limit 10, expandable rows)
                HStack {
                    sectionTitle(L10n.t("最近运行", "Recent Runs"), palette: p)
                    Spacer()
                    if isLoadingRuns {
                        ProgressView().scaleEffect(0.75)
                    } else {
                        Button {
                            RokBotHaptics.tick()
                            Task { await vm.loadAutomationRuns(id: routineId, limit: 10) }
                        } label: {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(p.textSecondary)
                        }
                        .buttonStyle(.plain)
                    }
                }

                RokBotCardGroup {
                    if runs.isEmpty {
                        HStack(spacing: 10) {
                            Image(systemName: "clock.arrow.circlepath")
                                .font(.system(size: 16))
                                .foregroundStyle(p.textMuted)
                            Text(isLoadingRuns
                                 ? L10n.t("正在加载运行记录…", "Loading run history…")
                                 : L10n.t("暂无运行记录", "No recent runs yet"))
                                .font(.system(size: 13.5))
                                .foregroundStyle(p.textSecondary)
                            Spacer()
                        }
                        .padding(14)
                    } else {
                        ForEach(Array(runs.prefix(10).enumerated()), id: \.element.id) { idx, run in
                            if idx > 0 { RokBotDivider() }
                            routineRunRow(run, palette: p)
                        }
                    }
                }
            }
            .padding(16)
        }
        .animation(.easeInOut(duration: 0.2), value: banner?.message)
        .background(p.bgSidebar.ignoresSafeArea())
        .navigationTitle(name)
        .navigationBarTitleDisplayMode(.inline)
        .task(id: "\(routineId)|\(triggerType)") {
            await vm.loadAutomationRuns(id: routineId, limit: 10)
            if triggerType == "webhook" {
                await loadCredential()
            }
        }
        .sheet(isPresented: $showEditor) {
            RoutineEditorSheet(vm: vm, existing: item, isAdmin: isAdminRole)
        }
        .confirmationDialog(
            L10n.t("删除例行任务？", "Delete Routine?"),
            isPresented: $showDeleteConfirm,
            titleVisibility: .visible
        ) {
            Button(L10n.t("删除", "Delete"), role: .destructive) {
                Task {
                    await vm.deleteAutomation(id: routineId)
                    dismiss()
                }
            }
            Button(L10n.t("取消", "Cancel"), role: .cancel) {}
        }
    }

    private func sectionTitle(_ title: String, palette p: RokBotPalette) -> some View {
        Text(title)
            .font(.system(size: RokBotType.sectionLabelSize, weight: RokBotType.sectionLabelWeight))
            .foregroundStyle(p.textSecondary)
            .padding(.leading, 4)
    }

    private func credentialRow(
        label: String,
        value: String,
        isMasked: Bool,
        revealed: Bool,
        canToggleReveal: Bool,
        onToggleReveal: (() -> Void)? = nil,
        copyKey: String,
        rawToCopy: String,
        palette p: RokBotPalette
    ) -> some View {
        let displayText: String = {
            if !isMasked || revealed || value == "—" { return value }
            if copyKey == "header" { return "Authorization: Bearer ••••••••••••••••" }
            return "••••••••••••••••••••••••"
        }()

        return HStack(spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                Text(label)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(p.textSecondary)
                Text(displayText)
                    .font(.system(size: 13, design: .monospaced))
                    .foregroundStyle(p.textPrimary)
                    .lineLimit(2)
                    .textSelection(.enabled)
            }
            Spacer(minLength: 8)
            if canToggleReveal, let onToggleReveal {
                Button {
                    RokBotHaptics.tick()
                    onToggleReveal()
                } label: {
                    Image(systemName: revealed ? "eye.slash" : "eye")
                        .font(.system(size: 14))
                        .foregroundStyle(p.textSecondary)
                        .frame(width: 32, height: 32)
                        .background(p.bgSurface2)
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
            }
            if !rawToCopy.isEmpty {
                let isCopied = copiedField == copyKey
                Button {
                    RokBotHaptics.confirm()
                    UIPasteboard.general.string = rawToCopy
                    withAnimation(.spring(response: 0.26, dampingFraction: 0.8)) {
                        copiedField = copyKey
                    }
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) {
                        if copiedField == copyKey {
                            withAnimation(.easeOut(duration: 0.2)) {
                                copiedField = nil
                            }
                        }
                    }
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: isCopied ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 12.5, weight: .semibold))
                        if isCopied {
                            Text(L10n.t("已复制 ✓", "Copied ✓"))
                                .font(.system(size: 11.5, weight: .semibold))
                        }
                    }
                    .foregroundStyle(isCopied ? .white : p.textPrimary)
                    .padding(.horizontal, isCopied ? 10 : 0)
                    .frame(minWidth: 32, minHeight: 32)
                    .background(isCopied ? p.success : p.bgSurface2)
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 14)
        .padding(.vertical, 12)
    }

    private func actionButton(
        icon: String,
        title: String,
        tint: Color,
        bg: Color,
        isBusy: Bool = false,
        palette p: RokBotPalette,
        action: @escaping () -> Void
    ) -> some View {
        Button {
            RokBotHaptics.lightClick()
            action()
        } label: {
            VStack(spacing: 4) {
                if isBusy {
                    ProgressView()
                        .scaleEffect(0.75)
                        .tint(tint)
                } else {
                    Image(systemName: icon)
                        .font(.system(size: 15, weight: .semibold))
                }
                Text(title)
                    .font(.system(size: 12, weight: .semibold))
            }
            .foregroundStyle(tint)
            .frame(maxWidth: .infinity)
            .frame(height: 54)
            .background(bg)
            .clipShape(RoundedRectangle(cornerRadius: 14, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 14, style: .continuous).stroke(p.border, lineWidth: 1))
        }
        .buttonStyle(RokBotTactileButtonStyle())
        .disabled(isBusy)
    }

    @ViewBuilder
    private func routineRunRow(_ run: RoutineRunRecord, palette p: RokBotPalette) -> some View {
        let isExpanded = expandedRunIds.contains(run.id)
        let statusColor: Color = run.isSuccess ? p.success : (run.isFailure ? p.danger : p.warning)
        let statusText: String = {
            if run.isSuccess { return L10n.t("成功", "Success") }
            if run.isFailure { return L10n.t("失败", "Failed") }
            if run.isRunning { return L10n.t("运行中", "Running") }
            return run.status.capitalized
        }()

        VStack(alignment: .leading, spacing: 0) {
            Button {
                RokBotHaptics.tick()
                withAnimation(.easeInOut(duration: 0.18)) {
                    if isExpanded {
                        expandedRunIds.remove(run.id)
                    } else {
                        expandedRunIds.insert(run.id)
                    }
                }
            } label: {
                HStack(spacing: 10) {
                    Circle()
                        .fill(statusColor)
                        .frame(width: 8, height: 8)
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 6) {
                            Text(statusText)
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(statusColor)
                            if let trigger = run.triggerType, !trigger.isEmpty {
                                Text(trigger.uppercased())
                                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                                    .foregroundStyle(p.textMuted)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(p.bgSurface2)
                                    .clipShape(Capsule())
                            }
                        }
                        if let ts = run.startedAtMs {
                            Text(RokBotDateFormatter.chatSeparator(ts))
                                .font(.system(size: 11.5))
                                .foregroundStyle(p.textSecondary)
                        }
                    }
                    Spacer()
                    Text(run.formattedDuration)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(p.textSecondary)
                    Image(systemName: isExpanded ? "chevron.up" : "chevron.down")
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(p.textMuted)
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 11)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded {
                VStack(alignment: .leading, spacing: 6) {
                    if let err = run.error, !err.isEmpty {
                        Text(err)
                            .font(.system(size: 12.5, design: .monospaced))
                            .foregroundStyle(p.danger)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    Text(run.output.isEmpty ? L10n.t("无输出内容", "No output") : run.output)
                        .font(.system(size: 12.5, design: .monospaced))
                        .foregroundStyle(run.output.isEmpty ? p.textMuted : p.textPrimary)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .textSelection(.enabled)
                }
                .padding(.horizontal, 14)
                .padding(.bottom, 12)
                .padding(.top, 2)
                .background(p.bgSurface2.opacity(0.45))
            }
        }
    }

    private func loadCredential() async {
        isLoadingCred = true
        credError = nil
        defer { isLoadingCred = false }
        do {
            credential = try await vm.fetchAutomationWebhookCredential(automationId: routineId)
            if !webhookId.isEmpty {
                await loadWebhookDeliveryLogs()
            }
        } catch {
            credError = error.localizedDescription
        }
    }

    private func runWebhookTest() async {
        guard !webhookId.isEmpty, !isTestingWebhook else { return }
        isTestingWebhook = true
        defer { isTestingWebhook = false }
        do {
            let delivery = try await session.http.testWebhook(id: webhookId)
            let code = delivery?.statusCode ?? 200
            let isOk = (200...299).contains(code) && (delivery?.error?.isEmpty ?? true)
            webhookTestResult = (
                ok: isOk,
                statusCode: code,
                latencyMs: delivery?.latencyMs,
                message: delivery?.error ?? (isOk ? L10n.t("Webhook 测试成功", "Webhook delivered") : L10n.t("投递失败", "Delivery failed"))
            )
            if isOk { RokBotHaptics.confirm() } else { RokBotHaptics.reject() }
            await loadWebhookDeliveryLogs()
        } catch let err as RokBotError {
            RokBotHaptics.reject()
            webhookTestResult = (ok: false, statusCode: err.statusCode, latencyMs: nil, message: err.localizedDescription)
            await loadWebhookDeliveryLogs()
        } catch {
            RokBotHaptics.reject()
            webhookTestResult = (ok: false, statusCode: nil, latencyMs: nil, message: error.localizedDescription)
        }
    }

    private func loadWebhookDeliveryLogs() async {
        guard !webhookId.isEmpty else { return }
        isLoadingLogs = true
        defer { isLoadingLogs = false }
        if let fetched = try? await session.http.getWebhookLogs(id: webhookId) {
            deliveryLogs = fetched
        }
    }

    @ViewBuilder
    private func webhookLogRow(_ log: WebhookDeliveryLog, palette p: RokBotPalette) -> some View {
        let isExp = expandedLogIds.contains(log.id)
        let isOk = log.ok || (200...299).contains(log.statusCode)
        let statusTint = isOk ? p.success : p.danger
        let timeLabel = log.receivedAtMs > 0
            ? Date(timeIntervalSince1970: log.receivedAtMs / 1000).formatted(date: .omitted, time: .shortened)
            : ""

        VStack(alignment: .leading, spacing: 0) {
            Button {
                RokBotHaptics.tick()
                if isExp {
                    expandedLogIds.remove(log.id)
                } else {
                    expandedLogIds.insert(log.id)
                }
            } label: {
                HStack(spacing: 8) {
                    Text("HTTP \(log.statusCode)")
                        .font(.system(size: 11, weight: .bold, design: .monospaced))
                        .foregroundStyle(statusTint)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(statusTint.opacity(0.12))
                        .clipShape(Capsule())
                    if let ms = log.latencyMs, ms > 0 {
                        Text("\(ms) ms")
                            .font(.system(size: 11, design: .monospaced))
                            .foregroundStyle(p.textMuted)
                    }
                    Text(log.error ?? (isOk ? "OK" : L10n.t("失败", "Error")))
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.textPrimary)
                        .lineLimit(1)
                    Spacer()
                    if !timeLabel.isEmpty {
                        Text(timeLabel)
                            .font(.system(size: 11))
                            .foregroundStyle(p.textMuted)
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExp, let preview = log.payloadJson, !preview.isEmpty {
                Text(preview)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(p.textSecondary)
                    .textSelection(.enabled)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(10)
                    .background(p.bgSurface2.opacity(0.6))
            }
        }
    }
}

private struct RoutineEditorSheet: View {
    @Bindable var vm: BotDetailViewModel
    let existing: JSONValue?
    let isAdmin: Bool
    var onCreated: ((JSONValue) -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @State private var name = ""
    @State private var triggerType = "cron"
    @State private var cron = "0 9 * * *"
    @State private var visual = VisualCronState()
    @State private var advancedExpanded = false
    @State private var selectedTimeZone = TimeZone.current.identifier
    @State private var unattendedPolicy: RoutineUnattendedPolicy = .ask
    @State private var prompt = ""
    @State private var enabled = true
    @State private var isSaving = false

    private var isCronValid: Bool {
        triggerType != "cron" || RoutineScheduleFormatter.isValidCron(cron)
    }

    private var canSave: Bool {
        !name.trimmingCharacters(in: .whitespaces).isEmpty && !isSaving && isCronValid
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            Form {
                Section(L10n.t("基本信息", "Details")) {
                    TextField(L10n.t("任务名称", "Routine name"), text: $name)
                    Toggle(L10n.t("启用", "Enabled"), isOn: $enabled)
                        .toggleStyle(RokBotMonochromeToggleStyle())
                }

                Section(L10n.t("触发方式", "Trigger")) {
                    RokBotSegmentedTabs(
                        options: [
                            RokBotSegmentedTabOption(value: "cron", label: L10n.t("定时计划", "Schedule")),
                            RokBotSegmentedTabOption(value: "webhook", label: L10n.t("Webhook 触发", "Webhook Trigger")),
                            RokBotSegmentedTabOption(value: "event", label: L10n.t("事件", "Event")),
                            RokBotSegmentedTabOption(value: "manual", label: L10n.t("手动", "Manual")),
                        ],
                        selection: $triggerType,
                        accentColor: p.textPrimary,
                        isCompact: true
                    )
                }

                if triggerType == "cron" {
                    RoutineCronEditorSection(
                        cron: $cron,
                        visual: $visual,
                        selectedTimeZone: $selectedTimeZone,
                        advancedExpanded: $advancedExpanded,
                        palette: p
                    )
                } else {
                    triggerFallbackSection
                }

                Section(L10n.t("无人值守审批策略", "Unattended Approval Policy")) {
                    if !isAdmin && unattendedPolicy == .allowAll {
                        HStack {
                            Text(L10n.t("当前策略", "Current Policy"))
                            Spacer()
                            Text(RoutineUnattendedPolicy.allowAll.label(isChinese: L10n.isChinese))
                                .foregroundStyle(p.warning)
                                .font(.callout)
                        }
                        Button(L10n.t("切换为安全策略（ask）", "Switch to ask")) {
                            unattendedPolicy = .ask
                        }
                        .font(.callout)
                    } else {
                        Picker(
                            L10n.t("审批策略", "Policy"),
                            selection: Binding(
                                get: { unattendedPolicy },
                                set: { unattendedPolicy = $0 }
                            )
                        ) {
                            ForEach(RoutineUnattendedPolicy.availablePolicies(isAdmin: isAdmin), id: \.self) { option in
                                Text(option.label(isChinese: L10n.isChinese)).tag(option)
                            }
                        }
                        .pickerStyle(.menu)
                    }

                    Text(unattendedPolicy.descriptionText(isChinese: L10n.isChinese))
                        .font(.caption)
                        .foregroundStyle(p.textSecondary)

                    if unattendedPolicy == .allowAll {
                        HStack(alignment: .top, spacing: 8) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .font(.system(size: 13))
                                .foregroundStyle(p.warning)
                                .padding(.top, 2)
                            Text(RoutineUnattendedPolicy.riskWarning(isAdmin: isAdmin, isChinese: L10n.isChinese))
                                .font(.caption)
                                .foregroundStyle(p.textPrimary)
                        }
                        .padding(10)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(p.warning.opacity(scheme == .dark ? 0.16 : 0.10))
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                }

                Section(L10n.t("执行提示词", "Prompt")) {
                    TextEditor(text: $prompt).frame(minHeight: 110)
                }
            }
            .navigationTitle(existing == nil ? L10n.t("新建例行任务", "New Routine") : L10n.t("编辑例行任务", "Edit Routine"))
            .navigationBarTitleDisplayMode(.inline)
            .onAppear { loadInitialState() }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L10n.t("取消", "Cancel")) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L10n.t("保存", "Save")) { save() }
                        .disabled(!canSave)
                }
            }
        }
    }

    @ViewBuilder
    private var triggerFallbackSection: some View {
        Section {
            if triggerType == "webhook" {
                Label(
                    L10n.t(
                        "创建后将立即打开详情页，显示专属 Webhook POST URL 与 Bearer 密钥。",
                        "Creates a dedicated Webhook POST URL and Bearer secret on the Routine Detail view."
                    ),
                    systemImage: "globe"
                )
                .font(.caption)
                .foregroundStyle(.secondary)
            } else if triggerType == "event" {
                Label(
                    L10n.t(
                        "事件触发任务保留原有事件配置；此处仅编辑名称、提示词与启用状态。",
                        "Event-triggered routines keep their existing event configuration; edit name, prompt and enabled state here."
                    ),
                    systemImage: "bolt.fill"
                )
                .font(.caption)
                .foregroundStyle(.secondary)
            } else {
                Label(
                    L10n.t(
                        "手动触发的例行任务可在详情页随时运行。",
                        "Manual routines can be run from the Routine Detail view at any time."
                    ),
                    systemImage: "hand.tap"
                )
                .font(.caption)
                .foregroundStyle(.secondary)
            }
        }
    }

    private func loadInitialState() {
        if let existing {
            name = existing["name"]?.text ?? ""
            triggerType = routineTriggerType(for: existing)
            let existingCron = existing["cron"]?.text ?? ""
            let initialCron = existingCron.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                ? "0 9 * * *"
                : existingCron
            cron = initialCron
            let parsedVisual = RoutineScheduleFormatter.parseCronToVisual(initialCron)
            visual = parsedVisual
            advancedExpanded = parsedVisual.frequency == .custom
            if let tz = routineTimeZoneId(for: existing), !tz.isEmpty {
                selectedTimeZone = tz
            }
            unattendedPolicy = RoutineUnattendedPolicy.normalize(existing["unattendedPolicy"]?.text)
            prompt = existing["prompt"]?.text ?? ""
            enabled = existing["enabled"]?.bool ?? true
        } else {
            unattendedPolicy = .ask
            let parsedVisual = RoutineScheduleFormatter.parseCronToVisual(cron)
            visual = parsedVisual
            advancedExpanded = parsedVisual.frequency == .custom
        }
    }

    private func save() {
        isSaving = true
        let trimmedCron = cron.trimmingCharacters(in: .whitespacesAndNewlines)
        let baseCron = trimmedCron.isEmpty ? "0 9 * * *" : trimmedCron
        let effectiveCron = triggerType == "cron"
            ? RoutineScheduleFormatter.normalizeMacro(baseCron)
            : ""
        let effectiveTimeZone = triggerType == "cron" ? selectedTimeZone : nil
        let policyToSend: String? = (!isAdmin && unattendedPolicy == .allowAll) ? nil : unattendedPolicy.rawValue
        Task {
            defer { isSaving = false }
            if let id = existing?["id"]?.text {
                await vm.updateAutomation(
                    id: id,
                    name: name,
                    prompt: prompt,
                    cron: effectiveCron,
                    enabled: enabled,
                    triggerType: triggerType,
                    timeZone: effectiveTimeZone,
                    unattendedPolicy: policyToSend
                )
                dismiss()
            } else {
                let created = await vm.createAutomation(
                    name: name,
                    prompt: prompt,
                    cron: effectiveCron,
                    triggerType: triggerType,
                    enabled: enabled,
                    timeZone: effectiveTimeZone,
                    unattendedPolicy: policyToSend
                )
                dismiss()
                if let created {
                    onCreated?(created)
                }
            }
        }
    }
}

private struct RoutineCronEditorSection: View {
    @Binding var cron: String
    @Binding var visual: VisualCronState
    @Binding var selectedTimeZone: String
    @Binding var advancedExpanded: Bool
    let palette: RokBotPalette

    private static let weekdayOrder = [1, 2, 3, 4, 5, 6, 0]

    private var cronValid: Bool {
        RoutineScheduleFormatter.isValidCron(cron)
    }

    var body: some View {
        Section(L10n.t("执行计划", "Schedule")) {
            previewRow
            frequencyPicker
            frequencyControls
            advancedCronSection
            timeZonePicker
        }
    }

    @ViewBuilder
    private var previewRow: some View {
        if cronValid {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "clock")
                    .foregroundStyle(palette.accent)
                Text(
                    L10n.t(
                        "将在：\(RoutineScheduleFormatter.describeCron(cron, isChinese: true)) 执行",
                        "Runs: \(RoutineScheduleFormatter.describeCron(cron, isChinese: false))"
                    )
                )
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(palette.textPrimary)
            }
            .padding(.vertical, 4)
        } else {
            HStack(alignment: .top, spacing: 8) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .foregroundStyle(palette.danger)
                Text(L10n.t("Cron 表达式无效", "Invalid cron expression"))
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(palette.danger)
            }
            .padding(.vertical, 4)
        }
    }

    private var frequencyPicker: some View {
        Picker(L10n.t("重复频率", "Frequency"), selection: frequencyBinding) {
            ForEach(VisualCronFrequency.allCases, id: \.self) { frequency in
                Text(routineFrequencyLabel(frequency)).tag(frequency)
            }
        }
        .pickerStyle(.menu)
    }

    @ViewBuilder
    private var frequencyControls: some View {
        switch visual.frequency {
        case .hourly:
            minutePicker
        case .daily:
            timePickerRow
        case .weekdays:
            timePickerRow
        case .weekly:
            weeklyDayPicker
            timePickerRow
        case .monthly:
            dayOfMonthPicker
            timePickerRow
        case .interval:
            intervalUnitPicker
            intervalStepPicker
        case .custom:
            Text(
                L10n.t(
                    "复杂表达式请在下方 Cron 输入框中编辑，原表达式会被完整保留。",
                    "Edit complex expressions in the Cron field below; the original value is preserved."
                )
            )
            .font(.system(size: 12))
            .foregroundStyle(palette.textMuted)
        }
    }

    private var minutePicker: some View {
        Picker(L10n.t("每小时的第几分钟", "Minute of hour"), selection: minuteBinding) {
            ForEach(0..<60, id: \.self) { minute in
                Text(String(format: ":%02d", minute)).tag(minute)
            }
        }
        .pickerStyle(.menu)
    }

    private var dayOfMonthPicker: some View {
        Picker(L10n.t("每月第几日", "Day of month"), selection: dayOfMonthBinding) {
            ForEach(1...31, id: \.self) { day in
                Text(L10n.t("\(day) 日", "Day \(day)")).tag(day)
            }
        }
        .pickerStyle(.menu)
    }

    private var weeklyDayPicker: some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(L10n.t("每周重复日期（可多选）", "Days of week (multi-select)"))
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(palette.textSecondary)
            HStack(spacing: 4) {
                ForEach(Self.weekdayOrder, id: \.self) { day in
                    weekdayButton(day)
                }
            }
        }
        .padding(.vertical, 2)
    }

    private func weekdayButton(_ day: Int) -> some View {
        let selectedDay = visual.weekdays.contains(day)
        return Button {
            toggleWeekday(day)
        } label: {
            Text(routineWeekdayShortLabel(day))
                .font(.system(size: 12, weight: selectedDay ? .semibold : .regular))
                .foregroundStyle(selectedDay ? palette.accentText : palette.textPrimary)
                .frame(maxWidth: .infinity)
                .padding(.vertical, 9)
                .background(selectedDay ? palette.accent : palette.bgSurface2)
                .clipShape(RoundedRectangle(cornerRadius: 8))
        }
        .buttonStyle(.plain)
    }

    private var timePickerRow: some View {
        DatePicker(
            L10n.t("执行时间", "Time"),
            selection: timeDateBinding,
            displayedComponents: .hourAndMinute
        )
        .environment(\.calendar, routineGregorianCalendar())
    }

    private var intervalUnitPicker: some View {
        Picker(L10n.t("间隔单位", "Interval unit"), selection: intervalUnitBinding) {
            Text(L10n.t("分钟", "Minutes")).tag(VisualIntervalUnit.minute)
            Text(L10n.t("小时", "Hours")).tag(VisualIntervalUnit.hour)
        }
        .pickerStyle(.segmented)
    }

    private var intervalStepPicker: some View {
        Picker(L10n.t("间隔步长", "Interval step"), selection: intervalValueBinding) {
            ForEach(1...intervalMaxValue, id: \.self) { value in
                Text(intervalStepLabel(value)).tag(value)
            }
        }
        .pickerStyle(.menu)
    }

    @ViewBuilder
    private var advancedCronSection: some View {
        DisclosureGroup(isExpanded: advancedBinding) {
            TextField("0 9 * * *", text: cronTextBinding)
                .font(.system(size: 14, design: .monospaced))
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
        } label: {
            Text(
                L10n.t(
                    "高级：Cron 表达式（\(cron)）",
                    "Advanced: Cron expression (\(cron))"
                )
            )
            .font(.system(size: 13))
            .foregroundStyle(palette.textSecondary)
            .lineLimit(1)
            .truncationMode(.middle)
        }
    }

    private var timeZonePicker: some View {
        Picker(L10n.t("执行时区", "Time Zone"), selection: timeZoneBinding) {
            ForEach(timeZoneOptions, id: \.self) { zone in
                Text(timeZoneDisplayName(zone)).tag(zone)
            }
        }
        .pickerStyle(.menu)
    }

    private var frequencyBinding: Binding<VisualCronFrequency> {
        Binding(
            get: { visual.frequency },
            set: { next in selectFrequency(next) }
        )
    }

    private var minuteBinding: Binding<Int> {
        Binding(
            get: { min(59, max(0, visual.minute)) },
            set: { value in
                var next = visual
                next.minute = min(59, max(0, value))
                applyVisual(next)
            }
        )
    }

    private var dayOfMonthBinding: Binding<Int> {
        Binding(
            get: { min(31, max(1, visual.dayOfMonth)) },
            set: { value in
                var next = visual
                next.dayOfMonth = min(31, max(1, value))
                applyVisual(next)
            }
        )
    }

    private var timeDateBinding: Binding<Date> {
        Binding(
            get: { routineTimeDate(hour: visual.hour, minute: visual.minute) },
            set: { value in
                let hm = routineHourMinute(from: value)
                var next = visual
                next.hour = hm.hour
                next.minute = hm.minute
                applyVisual(next)
            }
        )
    }

    private var intervalMaxValue: Int {
        visual.intervalUnit == .hour ? 23 : 59
    }

    private var intervalUnitBinding: Binding<VisualIntervalUnit> {
        Binding(
            get: { visual.intervalUnit },
            set: { unit in
                var next = visual
                next.intervalUnit = unit
                let maxValue = unit == .hour ? 23 : 59
                next.intervalValue = min(maxValue, max(1, next.intervalValue))
                RokBotHaptics.tick()
                applyVisual(next)
            }
        )
    }

    private var intervalValueBinding: Binding<Int> {
        Binding(
            get: { min(intervalMaxValue, max(1, visual.intervalValue)) },
            set: { value in
                var next = visual
                next.intervalValue = min(intervalMaxValue, max(1, value))
                RokBotHaptics.tick()
                applyVisual(next)
            }
        )
    }

    private var advancedBinding: Binding<Bool> {
        Binding(
            get: { advancedExpanded || visual.frequency == .custom },
            set: { expanded in advancedExpanded = expanded }
        )
    }

    private var cronTextBinding: Binding<String> {
        Binding(
            get: { cron },
            set: { next in handleCronInput(next) }
        )
    }

    private var timeZoneBinding: Binding<String> {
        Binding(
            get: { selectedTimeZone.isEmpty ? TimeZone.current.identifier : selectedTimeZone },
            set: { next in
                RokBotHaptics.tick()
                selectedTimeZone = next
            }
        )
    }

    private var timeZoneOptions: [String] {
        let device = TimeZone.current.identifier
        var values = [device]
        if !selectedTimeZone.isEmpty {
            values.append(selectedTimeZone)
        }
        values.append(contentsOf: routineCommonTimeZones)
        var seen = Set<String>()
        return values.filter { !$0.isEmpty && seen.insert($0).inserted }
    }

    private func timeZoneDisplayName(_ zone: String) -> String {
        if zone == TimeZone.current.identifier {
            return "\(zone) (\(L10n.t("本机", "Device")))"
        }
        return zone
    }

    private func intervalStepLabel(_ value: Int) -> String {
        if visual.intervalUnit == .hour {
            return L10n.t("\(value) 小时", "\(value) hours")
        }
        return L10n.t("\(value) 分钟", "\(value) minutes")
    }

    private func selectFrequency(_ frequency: VisualCronFrequency) {
        RokBotHaptics.tick()
        if frequency == .custom {
            var next = visual
            next.frequency = .custom
            next.customCron = cron
            visual = next
            advancedExpanded = true
            return
        }
        var next = visual
        next.frequency = frequency
        switch frequency {
        case .weekly:
            if next.weekdays.isEmpty {
                next.weekdays = [1]
            }
        case .monthly:
            next.dayOfMonth = min(31, max(1, next.dayOfMonth))
        case .interval:
            next.minute = 0
            let maxValue = next.intervalUnit == .hour ? 23 : 59
            next.intervalValue = min(maxValue, max(1, next.intervalValue))
        default:
            break
        }
        applyVisual(next)
        advancedExpanded = false
    }

    private func applyVisual(_ next: VisualCronState) {
        visual = next
        cron = RoutineScheduleFormatter.buildCronFromVisual(next)
    }

    private func handleCronInput(_ next: String) {
        cron = next
        let parsed = RoutineScheduleFormatter.parseCronToVisual(next)
        visual = parsed
        if parsed.frequency == .custom {
            advancedExpanded = true
        }
    }

    private func toggleWeekday(_ day: Int) {
        var next = visual
        let current = Set(next.weekdays)
        var updated = current
        if current.contains(day) {
            if current.count > 1 {
                updated.remove(day)
            }
        } else {
            updated.insert(day)
        }
        next.weekdays = updated.filter { $0 >= 0 && $0 <= 6 }.sorted()
        RokBotHaptics.tick()
        applyVisual(next)
    }
}

private struct BotSkillsSheet: View {
    @Bindable var vm: BotDetailViewModel
    @Environment(\.dismiss) private var dismiss
    @State private var showEditor = false
    @State private var editingSkill: JSONValue?
    @State private var deleteCandidate: JSONValue?

    var body: some View {
        NavigationStack {
            List {
                if vm.skills.isEmpty {
                    VStack(spacing: 14) {
                        ContentUnavailableView(L10n.t("暂无技能", "No skills"), systemImage: "wand.and.stars")
                        Button {
                            editingSkill = nil
                            showEditor = true
                        } label: {
                            Label(L10n.t("新建技能", "New Skill"), systemImage: "plus")
                                .font(.system(size: 15, weight: .semibold))
                        }
                        .buttonStyle(.borderedProminent)
                    }
                    .frame(maxWidth: .infinity)
                    .listRowBackground(Color.clear)
                } else {
                    ForEach(Array(vm.skills.enumerated()), id: \.offset) { _, skill in
                        let name = skill["name"]?.text ?? skill["id"]?.text ?? "Skill"
                        let summary = skill["summary"]?.text ?? skill["content"]?.text ?? ""
                        Button {
                            editingSkill = skill
                            showEditor = true
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                Text(name).font(.headline)
                                if !summary.isEmpty {
                                    Text(summary).font(.caption).foregroundStyle(.secondary).lineLimit(2)
                                }
                            }
                        }
                        .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                            if skill["id"]?.text != nil {
                                Button(role: .destructive) {
                                    deleteCandidate = skill
                                } label: {
                                    Label(L10n.t("删除", "Delete"), systemImage: "trash")
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle(L10n.t("技能", "Skills"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L10n.t("关闭", "Close")) { dismiss() } }
                ToolbarItem(placement: .topBarTrailing) {
                    Button {
                        editingSkill = nil
                        showEditor = true
                    } label: {
                        Image(systemName: "plus")
                    }
                    .accessibilityLabel(L10n.t("新建技能", "New Skill"))
                }
            }
            .sheet(isPresented: $showEditor) {
                SkillEditorSheet(vm: vm, existing: editingSkill)
            }
            .confirmationDialog(
                L10n.t("删除技能？", "Delete skill?"),
                isPresented: Binding(get: { deleteCandidate != nil }, set: { if !$0 { deleteCandidate = nil } }),
                titleVisibility: .visible
            ) {
                Button(L10n.t("删除", "Delete"), role: .destructive) {
                    if let sid = deleteCandidate?["id"]?.text {
                        Task { await vm.deleteSkill(skillId: sid) }
                    }
                    deleteCandidate = nil
                }
                Button(L10n.t("取消", "Cancel"), role: .cancel) { deleteCandidate = nil }
            }
        }
    }
}

private struct SkillEditorSheet: View {
    @Bindable var vm: BotDetailViewModel
    let existing: JSONValue?
    @Environment(\.dismiss) private var dismiss
    @State private var name = ""
    @State private var content = ""
    @State private var revisions: [JSONValue] = []
    @State private var showDeleteConfirm = false

    var body: some View {
        NavigationStack {
            Form {
                TextField(L10n.t("技能名称", "Skill name"), text: $name)
                Section(L10n.t("技能指令", "Skill content")) {
                    TextEditor(text: $content).frame(minHeight: 160)
                }
                if let sid = existing?["id"]?.text {
                    Section {
                        Button(role: .destructive) {
                            showDeleteConfirm = true
                        } label: {
                            Label(L10n.t("删除技能", "Delete Skill"), systemImage: "trash")
                        }
                        .confirmationDialog(L10n.t("删除技能？", "Delete skill?"), isPresented: $showDeleteConfirm, titleVisibility: .visible) {
                            Button(L10n.t("删除", "Delete"), role: .destructive) {
                                Task {
                                    await vm.deleteSkill(skillId: sid)
                                    dismiss()
                                }
                            }
                            Button(L10n.t("取消", "Cancel"), role: .cancel) {}
                        }
                    }
                }
                if !revisions.isEmpty {
                    Section(L10n.t("历史版本", "Revisions")) {
                        ForEach(Array(revisions.enumerated()), id: \.offset) { _, rev in
                            let rid = rev["id"]?.text ?? ""
                            let ver = rev["version"]?.int ?? 1
                            HStack {
                                Text("v\(ver)")
                                Spacer()
                                Button(L10n.t("恢复", "Restore")) {
                                    if let sid = existing?["id"]?.text {
                                        Task {
                                            await vm.restoreSkillRevision(skillId: sid, revisionId: rid)
                                            dismiss()
                                        }
                                    }
                                }
                                .buttonStyle(.bordered)
                            }
                        }
                    }
                }
            }
            .navigationTitle(existing == nil ? L10n.t("新建技能", "New Skill") : L10n.t("编辑技能", "Edit Skill"))
            .navigationBarTitleDisplayMode(.inline)
            .task {
                if let existing {
                    name = existing["name"]?.text ?? ""
                    content = existing["content"]?.text ?? ""
                    if let sid = existing["id"]?.text {
                        revisions = await vm.loadSkillRevisions(skillId: sid)
                    }
                }
            }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L10n.t("取消", "Cancel")) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L10n.t("保存", "Save")) {
                        Task {
                            await vm.saveSkill(skillId: existing?["id"]?.text, name: name, content: content)
                            dismiss()
                        }
                    }
                    .disabled(name.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            }
        }
    }
}

private struct LibraryFilesSheet: View {
    @Bindable var vm: BotDetailViewModel
    let http: RokBotHTTPClient
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @State private var showImporter = false
    @State private var showPhotosPicker = false
    @State private var pickedPhoto: PhotosPickerItem? = nil
    @State private var isUploading = false
    @State private var fullscreenPreview: LibraryPreviewItem? = nil
    @State private var sheetPreview: LibraryPreviewItem? = nil
    @State private var pendingDeleteName: String? = nil

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            List {
                if vm.libraryFiles.isEmpty {
                    ContentUnavailableView(L10n.t("资料库为空", "Library empty"), systemImage: "folder")
                } else {
                    ForEach(Array(vm.libraryFiles.enumerated()), id: \.offset) { _, file in
                        let name = file["name"]?.text ?? "file"
                        let bytes = file["sizeBytes"]?.int ?? 0
                        let contentType = file["contentType"]?.text
                        let kind = LibraryFileRouter.previewKind(fileName: name, contentType: contentType)

                        Button {
                            RokBotHaptics.lightClick()
                            let item = LibraryPreviewItem(agentId: vm.agentId, file: file)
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
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L10n.t("关闭", "Close")) { dismiss() } }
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
                    }
                }
            }
            .photosPicker(isPresented: $showPhotosPicker, selection: $pickedPhoto, matching: .any(of: [.images, .videos]))
            .onChange(of: pickedPhoto) { _, item in
                guard let item else { return }
                pickedPhoto = nil
                Task { await uploadPickedPhoto(item) }
            }
            .fileImporter(isPresented: $showImporter, allowedContentTypes: [.item]) { res in
                if case .success(let url) = res {
                    let ok = url.startAccessingSecurityScopedResource()
                    defer { if ok { url.stopAccessingSecurityScopedResource() } }
                    if let data = try? Data(contentsOf: url) {
                        Task {
                            isUploading = true
                            defer { isUploading = false }
                            try? await vm.uploadFile(name: url.lastPathComponent, data: data)
                        }
                    }
                }
            }
            .fullScreenCover(item: $fullscreenPreview) { item in
                LibraryFilePreviewModal(item: item, http: http) {
                    fullscreenPreview = nil
                }
            }
            .sheet(item: $sheetPreview) { item in
                LibraryFilePreviewModal(item: item, http: http) {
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
                        Task { try? await vm.deleteFile(name: name) }
                    }
                }
                Button(L10n.t("取消", "Cancel"), role: .cancel) { pendingDeleteName = nil }
            } message: {
                if let name = pendingDeleteName {
                    Text(L10n.t("确定从资料库永久删除「\(name)」吗？", "Permanently delete \"\(name)\" from Library?"))
                }
            }
        }
    }

    private func uploadPickedPhoto(_ item: PhotosPickerItem) async {
        isUploading = true
        defer { isUploading = false }
        guard let data = try? await item.loadTransferable(type: Data.self) else { return }
        let ext = item.supportedContentTypes.first?.preferredFilenameExtension ?? "jpg"
        let name = "media-\(Int(Date().timeIntervalSince1970)).\(ext)"
        try? await vm.uploadFile(name: name, data: data)
    }
}

private struct BotMemorySheet: View {
    @Bindable var vm: BotDetailViewModel
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme

    @State private var draftContent: String = ""
    @State private var didHydrate = false
    @State private var savedBanner = false
    @State private var itemTab: String = "active"

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let activeItems = vm.memoryDocument.items.filter { $0.status == "active" }
        let archivedItems = vm.memoryDocument.items.filter { $0.status == "archived" || $0.status == "superseded" }
        let visibleItems = itemTab == "active" ? activeItems : archivedItems
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    if let err = vm.memoryError {
                        Text(err)
                            .font(.system(size: 13))
                            .foregroundStyle(p.danger)
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(p.danger.opacity(0.1))
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                    }

                    if savedBanner {
                        HStack(spacing: 8) {
                            Image(systemName: "checkmark.circle.fill")
                                .foregroundStyle(p.success)
                            Text(L10n.t("记忆已保存", "Memory saved"))
                                .font(.system(size: 13.5, weight: .semibold))
                                .foregroundStyle(p.textPrimary)
                            Spacer()
                        }
                        .padding(12)
                        .background(p.success.opacity(0.12))
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .transition(.opacity)
                    }

                    if !vm.memoryDocument.readOnly {
                        RokBotCardGroup {
                            Toggle(
                                L10n.t("自动从对话提炼记忆", "Auto-extract from chats"),
                                isOn: Binding(
                                    get: { vm.memoryDocument.learnEnabled },
                                    set: { next in Task { await vm.toggleMemoryLearnEnabled(next) } }
                                )
                            )
                            .padding(.horizontal, 14)
                            .padding(.vertical, 10)
                            RokBotDivider()
                            HStack {
                                Text(L10n.t("全局记忆权限", "Shared memory"))
                                    .font(.system(size: 13.5))
                                    .foregroundStyle(p.textPrimary)
                                Spacer()
                                Picker(
                                    "",
                                    selection: Binding(
                                        get: { vm.memoryDocument.policy?.sharedMemoryAccess ?? "read_write" },
                                        set: { next in Task { await vm.updateMemoryPolicy(sharedMemoryAccess: next) } }
                                    )
                                ) {
                                    Text(L10n.t("读写", "Read & Write")).tag("read_write")
                                    Text(L10n.t("只读", "Read-only")).tag("read_only")
                                    Text(L10n.t("停用", "Disabled")).tag("disabled")
                                }
                                .pickerStyle(.menu)
                            }
                            .padding(.horizontal, 14)
                            .padding(.vertical, 8)
                            if let extKind = vm.memoryDocument.externalProviderKind, !extKind.isEmpty, extKind != "none" {
                                RokBotDivider()
                                Toggle(
                                    L10n.t("外部插件 (\(vm.memoryDocument.externalProviderLabel ?? extKind))", "Provider (\(vm.memoryDocument.externalProviderLabel ?? extKind))"),
                                    isOn: Binding(
                                        get: { vm.memoryDocument.policy?.externalProviderEnabled ?? true },
                                        set: { next in Task { await vm.updateMemoryPolicy(externalProviderEnabled: next) } }
                                    )
                                )
                                .padding(.horizontal, 14)
                                .padding(.vertical, 10)
                            }
                            if let used = vm.memoryDocument.usedChars, let budget = vm.memoryDocument.budgetChars, budget > 0 {
                                RokBotDivider()
                                HStack {
                                    Text(L10n.t("记忆容量", "Budget"))
                                        .font(.system(size: 12))
                                        .foregroundStyle(p.textMuted)
                                    Spacer()
                                    Text("\(used) / \(budget) chars")
                                        .font(.system(size: 12, design: .monospaced))
                                        .foregroundStyle((vm.memoryDocument.usagePct ?? 0) >= 85 ? p.warning : p.textSecondary)
                                }
                                .padding(.horizontal, 14)
                                .padding(.vertical, 8)
                            }
                            RokBotDivider()
                            HStack(spacing: 10) {
                                Button {
                                    RokBotHaptics.lightClick()
                                    Task { await vm.extractMemoryNow() }
                                } label: {
                                    Label(L10n.t("立即提炼", "Extract Now"), systemImage: "sparkles")
                                        .font(.system(size: 13, weight: .medium))
                                        .foregroundStyle(p.textPrimary)
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 8)
                                        .background(p.bgSurface2)
                                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                }
                                .buttonStyle(.plain)
                                .disabled(vm.isLoadingMemory)

                                Button {
                                    RokBotHaptics.lightClick()
                                    Task { await vm.runMemoryDream() }
                                } label: {
                                    Label(L10n.t("整理记忆", "Auto Dream"), systemImage: "brain.head.profile")
                                        .font(.system(size: 13, weight: .medium))
                                        .foregroundStyle(p.textPrimary)
                                        .frame(maxWidth: .infinity)
                                        .padding(.vertical, 8)
                                        .background(p.bgSurface2)
                                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                                }
                                .buttonStyle(.plain)
                                .disabled(vm.isLoadingMemory)
                            }
                            .padding(12)
                        }
                    }

                    if !vm.memoryDocument.items.isEmpty {
                        RokBotSegmentedTabs(
                            options: [
                                RokBotSegmentedTabOption(value: "active", label: L10n.t("活跃 (\(activeItems.count))", "Active (\(activeItems.count))")),
                                RokBotSegmentedTabOption(value: "archived", label: L10n.t("归档 (\(archivedItems.count))", "Archive (\(archivedItems.count))")),
                            ],
                            selection: $itemTab,
                            isCompact: true
                        )

                        if !visibleItems.isEmpty {
                            RokBotCardGroup {
                                ForEach(Array(visibleItems.enumerated()), id: \.element.id) { idx, entry in
                                    if idx > 0 { RokBotDivider() }
                                    HStack(alignment: .top, spacing: 10) {
                                        VStack(alignment: .leading, spacing: 4) {
                                            HStack(spacing: 6) {
                                                Text(entry.category.uppercased())
                                                    .font(.system(size: 10, weight: .bold, design: .monospaced))
                                                    .foregroundStyle(p.textSecondary)
                                                if entry.pinned {
                                                    Image(systemName: "pin.fill")
                                                        .font(.system(size: 10))
                                                        .foregroundStyle(p.textPrimary)
                                                }
                                                if entry.status == "superseded" {
                                                    Text(L10n.t("已替代", "Superseded"))
                                                        .font(.system(size: 10))
                                                        .foregroundStyle(p.textMuted)
                                                }
                                            }
                                            Text(entry.content)
                                                .font(.system(size: 14))
                                                .foregroundStyle(p.textPrimary)
                                        }
                                        Spacer(minLength: 4)
                                        if !vm.memoryDocument.readOnly {
                                            HStack(spacing: 2) {
                                                if itemTab == "active" {
                                                    Button {
                                                        Task { await vm.toggleMemoryItemPin(entry) }
                                                    } label: {
                                                        Image(systemName: entry.pinned ? "pin.slash" : "pin")
                                                            .font(.system(size: 13))
                                                            .foregroundStyle(p.textSecondary)
                                                            .frame(width: 28, height: 28)
                                                    }
                                                    .buttonStyle(.plain)
                                                    Button {
                                                        Task { await vm.setMemoryItemStatus(entry, status: "archived") }
                                                    } label: {
                                                        Image(systemName: "archivebox")
                                                            .font(.system(size: 13))
                                                            .foregroundStyle(p.textSecondary)
                                                            .frame(width: 28, height: 28)
                                                    }
                                                    .buttonStyle(.plain)
                                                } else {
                                                    Button {
                                                        Task { await vm.setMemoryItemStatus(entry, status: "active") }
                                                    } label: {
                                                        Image(systemName: "arrow.uturn.backward")
                                                            .font(.system(size: 13))
                                                            .foregroundStyle(p.textSecondary)
                                                            .frame(width: 28, height: 28)
                                                    }
                                                    .buttonStyle(.plain)
                                                }
                                                Button {
                                                    Task { await vm.deleteMemoryItem(entry) }
                                                } label: {
                                                    Image(systemName: "trash")
                                                        .font(.system(size: 13))
                                                        .foregroundStyle(p.danger)
                                                        .frame(width: 28, height: 28)
                                                }
                                                .buttonStyle(.plain)
                                            }
                                        }
                                    }
                                    .padding(12)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                        }
                    }

                    Text(L10n.t("长期记忆内容", "Long-term Memory"))
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(p.textSecondary)
                        .padding(.leading, 4)

                    ZStack(alignment: .topLeading) {
                        RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous)
                            .fill(p.bgCard)
                        if vm.isLoadingMemory && !didHydrate {
                            ProgressView()
                                .frame(maxWidth: .infinity, minHeight: 200)
                        } else {
                            if draftContent.isEmpty {
                                Text(L10n.t("记录该 Bot 应长期记住的事实、偏好与上下文…", "Add persistent facts, preferences, and context for this Bot…"))
                                    .font(.system(size: 14))
                                    .foregroundStyle(p.textMuted)
                                    .padding(14)
                                    .allowsHitTesting(false)
                            }
                            TextEditor(text: $draftContent)
                                .font(.system(size: 14.5))
                                .foregroundStyle(p.textPrimary)
                                .scrollContentBackground(.hidden)
                                .padding(10)
                                .frame(minHeight: 220)
                                .disabled(vm.memoryDocument.readOnly || vm.isSavingMemory)
                        }
                    }
                    .overlay(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous).stroke(p.border, lineWidth: 1))
                }
                .padding(16)
            }
            .background(p.bgSidebar.ignoresSafeArea())
            .navigationTitle(L10n.t("Bot 记忆", "Bot Memory"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
                ToolbarItem(placement: .confirmationAction) {
                    if vm.isSavingMemory {
                        ProgressView()
                    } else {
                        Button(L10n.t("保存", "Save")) {
                            Task {
                                do {
                                    try await vm.saveMemory(content: draftContent)
                                    RokBotHaptics.confirm()
                                    withAnimation { savedBanner = true }
                                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.8) {
                                        withAnimation { savedBanner = false }
                                    }
                                } catch {
                                    RokBotHaptics.reject()
                                }
                            }
                        }
                        .disabled(vm.isLoadingMemory || vm.memoryDocument.readOnly)
                    }
                }
            }
            .task {
                await vm.loadMemory()
                draftContent = vm.memoryDocument.content
                didHydrate = true
            }
        }
    }
}

internal struct HostModelPickerSheet: View {
    let title: String
    var subtitleTag: String? = nil
    let profiles: [ModelSummaryProfile]
    var providers: [HostModelProviderInfo] = []
    var catalogByProvider: [String: [HostModelCatalogItem]] = [:]
    let selectedProfileId: String?
    let defaultProfileId: String?
    var allowInherit: Bool = true
    var inheritTitle: String? = nil
    var inheritSubtitle: String? = nil
    var showEffort: Bool = false
    var activeEffort: String = "default"
    var supportedEfforts: [String] = []
    var isBusy: Bool = false
    let onSelectProfile: (String?, String) async -> Bool
    var onSelectEffort: ((String) async -> Void)? = nil
    var onEnableCustomModel: ((String, String, String, Int) async -> Void)? = nil
    var onRefresh: (() async -> Void)? = nil

    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @Environment(\.horizontalSizeClass) private var sizeClass
    @State private var searchQuery = ""
    @State private var activeScope: HostModelFilterScope = .all
    @State private var favorites: Set<String> = HostModelPickerCore.loadFavorites()
    @State private var isWorking = false
    @State private var enablingKey: String? = nil

    private var indigoFg: Color { scheme == .dark ? Color(rokHex: "#A5B4FC") : Color(rokHex: "#4F46E5") }
    private var indigoBg: Color { scheme == .dark ? Color(rokHex: "#818CF8").opacity(0.20) : Color(rokHex: "#4F46E5").opacity(0.11) }
    private var rowSelBg: Color { scheme == .dark ? Color(rokHex: "#818CF8").opacity(0.16) : Color(rokHex: "#4F46E5").opacity(0.09) }

    private var railProviders: [HostModelProviderInfo] {
        var seen = Set<String>()
        var out: [HostModelProviderInfo] = []
        for pr in providers where seen.insert(pr.id).inserted {
            out.append(pr)
        }
        for prof in profiles {
            let pid = prof.providerId.isEmpty ? "default" : prof.providerId
            if seen.insert(pid).inserted {
                out.append(HostModelProviderInfo(id: pid, name: prof.providerName.isEmpty ? pid : prof.providerName))
            }
        }
        return out
    }

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        let built = HostModelPickerCore.buildGroups(
            profiles: profiles,
            providers: providers,
            catalogByProvider: catalogByProvider,
            scope: activeScope,
            query: searchQuery,
            favorites: favorites,
            includeCatalog: onEnableCustomModel != nil
        )
        let rawQuery = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        let targetCustomProv: HostModelProviderInfo? = {
            guard onEnableCustomModel != nil, !railProviders.isEmpty else { return nil }
            if case .provider(let pid) = activeScope {
                return railProviders.first(where: { $0.id == pid })
            }
            return railProviders.first(where: { !$0.baseUrl.hasPrefix("demo://") }) ?? railProviders.first
        }()
        let showCustomAdd = HostModelPickerCore.shouldOfferCustomModel(
            query: rawQuery,
            exactMatch: built.exactMatch,
            canAddCustom: targetCustomProv != nil
        )
        let defaultProfile = defaultProfileId.flatMap { did in profiles.first(where: { $0.id == did }) }
        let useVerticalRail = sizeClass == .regular

        VStack(spacing: 0) {
            // Header
            HStack(spacing: 8) {
                Text(title)
                    .font(.system(size: 16.5, weight: .bold))
                    .foregroundStyle(p.textPrimary)
                if let subtitleTag, !subtitleTag.isEmpty {
                    Text("· \(subtitleTag)")
                        .font(.system(size: 13))
                        .foregroundStyle(p.textMuted)
                        .lineLimit(1)
                }
                Spacer()
                if let onRefresh {
                    Button {
                        RokBotHaptics.tick()
                        Task { await onRefresh() }
                    } label: {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(p.textSecondary)
                            .frame(width: 32, height: 32)
                    }
                    .buttonStyle(.plain)
                }
                Button {
                    dismiss()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(p.textMuted)
                        .frame(width: 30, height: 30)
                        .background(p.bgSurface2)
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
            }
            .padding(.horizontal, 16)
            .padding(.top, 14)
            .padding(.bottom, 8)

            // Search bar (Host placeholder)
            HStack(spacing: 8) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 14))
                    .foregroundStyle(p.textMuted)
                TextField(
                    onEnableCustomModel != nil
                        ? L10n.t("筛选，或输入任意模型 ID...", "Filter, or enter any model ID...")
                        : L10n.t("筛选模型或服务商...", "Filter models or providers..."),
                    text: $searchQuery
                )
                .font(.system(size: 14))
                .foregroundStyle(p.textPrimary)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                if !searchQuery.isEmpty {
                    Button {
                        searchQuery = ""
                    } label: {
                        Image(systemName: "xmark.circle.fill")
                            .font(.system(size: 15))
                            .foregroundStyle(p.textMuted)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.horizontal, 14)
            .frame(height: 40)
            RokBotDivider()

            // Responsive Body: horizontal provider bar on iPhone, vertical 48pt rail on iPad
            if useVerticalRail {
                HStack(spacing: 0) {
                    ScrollView {
                        VStack(spacing: 5) {
                            scopeButton(scope: .all, icon: "square.grid.2x2", label: nil, palette: p)
                            scopeButton(scope: .favorites, icon: activeScope == .favorites ? "star.fill" : "star", label: nil, palette: p)
                            if !railProviders.isEmpty {
                                RokBotDivider().frame(width: 24).padding(.vertical, 2)
                            }
                            ForEach(railProviders) { prov in
                                providerScopeButton(prov: prov, showLabel: false, palette: p)
                            }
                        }
                        .padding(.vertical, 8)
                    }
                    .frame(width: 50)
                    Rectangle().fill(p.border.opacity(0.6)).frame(width: 0.5)
                    modelListScroll(
                        groups: built.groups,
                        defaultProfile: defaultProfile,
                        showCustomAdd: showCustomAdd,
                        customTarget: targetCustomProv,
                        rawQuery: rawQuery,
                        palette: p
                    )
                }
            } else {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        scopeButton(scope: .all, icon: "square.grid.2x2", label: L10n.t("全部", "All"), palette: p)
                        scopeButton(scope: .favorites, icon: activeScope == .favorites ? "star.fill" : "star", label: L10n.t("收藏", "Favorites"), palette: p)
                        if !railProviders.isEmpty {
                            Rectangle().fill(p.border).frame(width: 1, height: 18).padding(.horizontal, 2)
                        }
                        ForEach(railProviders) { prov in
                            providerScopeButton(prov: prov, showLabel: true, palette: p)
                        }
                    }
                    .padding(.horizontal, 12)
                    .padding(.vertical, 8)
                }
                RokBotDivider()
                modelListScroll(
                    groups: built.groups,
                    defaultProfile: defaultProfile,
                    showCustomAdd: showCustomAdd,
                    customTarget: targetCustomProv,
                    rawQuery: rawQuery,
                    palette: p
                )
            }

            // Optional Reasoning Effort Footer
            if showEffort && supportedEfforts.count > 1, let onSelectEffort {
                RokBotDivider()
                HStack(spacing: 8) {
                    Text(L10n.t("推理强度", "Effort"))
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(p.textMuted)
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: 6) {
                            ForEach(supportedEfforts, id: \.self) { effort in
                                let selected = activeEffort == effort
                                Button {
                                    RokBotHaptics.tick()
                                    Task {
                                        isWorking = true
                                        defer { isWorking = false }
                                        await onSelectEffort(effort)
                                    }
                                } label: {
                                    Text(ModelSummaryProfile.effortLabel(effort))
                                        .font(.system(size: 12, weight: selected ? .semibold : .medium))
                                        .foregroundStyle(selected ? p.accentText : p.textPrimary)
                                        .padding(.horizontal, 11)
                                        .padding(.vertical, 6)
                                        .background(selected ? p.accent : p.bgSurface2)
                                        .clipShape(Capsule())
                                }
                                .buttonStyle(.plain)
                                .disabled(isWorking || isBusy)
                            }
                        }
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 10)
            }
        }
        .background(p.bgCard.ignoresSafeArea())
        .presentationDetents([.medium, .large])
        .presentationDragIndicator(.visible)
    }

    private func scopeButton(scope: HostModelFilterScope, icon: String, label: String?, palette p: RokBotPalette) -> some View {
        let active = activeScope == scope
        return Button {
            RokBotHaptics.tick()
            activeScope = scope
        } label: {
            HStack(spacing: 5) {
                Image(systemName: icon)
                    .font(.system(size: 13.5, weight: .semibold))
                if let label {
                    Text(label)
                        .font(.system(size: 12.5, weight: active ? .semibold : .medium))
                        .lineLimit(1)
                }
            }
            .foregroundStyle(active ? indigoFg : p.textSecondary)
            .padding(.horizontal, label != nil ? 10 : 0)
            .frame(width: label == nil ? 36 : nil, height: 34)
            .background(active ? indigoBg : Color.clear)
            .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    private func providerScopeButton(prov: HostModelProviderInfo, showLabel: Bool, palette p: RokBotPalette) -> some View {
        let active = activeScope == .provider(prov.id)
        return Button {
            RokBotHaptics.tick()
            activeScope = .provider(prov.id)
        } label: {
            HStack(spacing: 5) {
                ModelBrandIcon(
                    brandKey: HostModelPickerCore.resolveModelBrandKey(name: prov.name, baseUrl: prov.baseUrl, extra: prov.oauthProviderId),
                    fallbackLabel: prov.name,
                    size: 15,
                    framed: false,
                    isProviderFallback: true
                )
                if showLabel {
                    Text(prov.name)
                        .font(.system(size: 12.5, weight: active ? .semibold : .medium))
                        .foregroundStyle(active ? indigoFg : p.textSecondary)
                        .lineLimit(1)
                        .frame(maxWidth: 96, alignment: .leading)
                }
            }
            .padding(.horizontal, showLabel ? 9 : 0)
            .frame(width: showLabel ? nil : 36, height: 34)
            .background(active ? indigoBg : Color.clear)
            .clipShape(RoundedRectangle(cornerRadius: 9, style: .continuous))
        }
        .buttonStyle(.plain)
    }

    @ViewBuilder
    private func modelListScroll(
        groups: [HostModelPickerGroup],
        defaultProfile: ModelSummaryProfile?,
        showCustomAdd: Bool,
        customTarget: HostModelProviderInfo?,
        rawQuery: String,
        palette p: RokBotPalette
    ) -> some View {
        ScrollView {
            LazyVStack(alignment: .leading, spacing: 2) {
                if allowInherit && rawQuery.isEmpty && activeScope == .all {
                    let selected = (selectedProfileId ?? "").isEmpty
                    Button {
                        RokBotHaptics.tick()
                        Task {
                            isWorking = true
                            defer { isWorking = false }
                            if await onSelectProfile(nil, "default") {
                                dismiss()
                            }
                        }
                    } label: {
                        HStack(spacing: 8) {
                            Text(inheritTitle ?? L10n.t("沿用默认路由", "Follow default route"))
                                .font(.system(size: 13.5, weight: .medium))
                                .foregroundStyle(p.textSecondary)
                            Text(
                                inheritSubtitle ?? defaultProfile.map {
                                    "\(HostModelPickerCore.displayModelName(profileName: $0.name, model: $0.model, providerName: $0.providerName)) · \($0.model)"
                                } ?? L10n.t("自动继承当前主模型", "Inherit primary model")
                            )
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(p.textMuted)
                            .lineLimit(1)
                            Spacer()
                            if selected {
                                Image(systemName: "checkmark")
                                    .font(.system(size: 12.5, weight: .bold))
                                    .foregroundStyle(indigoFg)
                            }
                        }
                        .padding(.horizontal, 10)
                        .frame(minHeight: 46)
                        .background(selected ? rowSelBg : Color.clear)
                        .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .disabled(isWorking || isBusy)
                }

                if groups.isEmpty && !showCustomAdd {
                    Text(
                        activeScope == .favorites
                            ? L10n.t("暂无收藏模型，点击右侧星标收藏", "No favorite models yet")
                            : L10n.t("无匹配模型", "No matching models")
                    )
                    .font(.system(size: 13))
                    .foregroundStyle(p.textMuted)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 28)
                } else {
                    ForEach(groups) { group in
                        HStack(spacing: 7) {
                            ModelBrandIcon(
                                brandKey: HostModelPickerCore.resolveModelBrandKey(name: group.providerName, baseUrl: group.providerBaseUrl),
                                fallbackLabel: group.providerName,
                                size: 20,
                                framed: true,
                                isProviderFallback: true
                            )
                            Text(group.providerName)
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(p.textMuted)
                        }
                        .padding(.horizontal, 10)
                        .padding(.top, 8)
                        .padding(.bottom, 2)

                        ForEach(group.profiles) { prof in
                            let selected = selectedProfileId == prof.id
                            let isDef = defaultProfileId == prof.id
                            let disp = HostModelPickerCore.displayModelName(profileName: prof.name, model: prof.model, providerName: group.providerName)
                            let badge = isDef
                                ? L10n.t("默认", "Default")
                                : (prof.isOAuth ? prof.oauthDisplayBadge : HostModelPickerCore.formatShortContext(prof.contextWindowTokens))
                            let fk = HostModelPickerCore.favoriteKey(providerId: group.providerId, model: prof.model)
                            let isFav = favorites.contains(fk)
                            let nextEff = selected ? activeEffort : "default"

                            HStack(spacing: 6) {
                                Button {
                                    RokBotHaptics.tick()
                                    Task {
                                        isWorking = true
                                        defer { isWorking = false }
                                        if await onSelectProfile(prof.id, nextEff) {
                                            dismiss()
                                        }
                                    }
                                } label: {
                                    HStack(spacing: 9) {
                                        ModelBrandIcon(
                                            brandKey: HostModelPickerCore.resolveProfileBrandKey(
                                                model: prof.model,
                                                profileName: prof.name,
                                                providerName: group.providerName,
                                                providerBaseUrl: group.providerBaseUrl
                                            ),
                                            fallbackLabel: disp,
                                            size: 28,
                                            framed: true
                                        )
                                        VStack(alignment: .leading, spacing: 2) {
                                            HStack(spacing: 5) {
                                                Text(disp)
                                                    .font(.system(size: 14, weight: selected ? .semibold : .medium))
                                                    .foregroundStyle(p.textPrimary)
                                                    .lineLimit(1)
                                                if let badge, !badge.isEmpty {
                                                    Text(badge)
                                                        .font(.system(size: 10, weight: .medium))
                                                        .foregroundStyle(prof.isOAuthExpiredOrError ? p.danger : indigoFg)
                                                        .padding(.horizontal, 5)
                                                        .padding(.vertical, 1.5)
                                                        .background(prof.isOAuthExpiredOrError ? p.danger.opacity(0.14) : indigoBg)
                                                        .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                                        .lineLimit(1)
                                                }
                                            }
                                            Text(prof.model)
                                                .font(.system(size: 11, design: .monospaced))
                                                .foregroundStyle(p.textMuted)
                                                .lineLimit(1)
                                        }
                                        Spacer(minLength: 2)
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .disabled(isWorking || isBusy)

                                Button {
                                    RokBotHaptics.tick()
                                    favorites = HostModelPickerCore.toggleFavorite(fk)
                                } label: {
                                    Image(systemName: isFav ? "star.fill" : "star")
                                        .font(.system(size: 14))
                                        .foregroundStyle(isFav ? Color(rokHex: "#F59E0B") : p.textMuted.opacity(0.5))
                                        .frame(width: 34, height: 34)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.leading, 10)
                            .padding(.trailing, 4)
                            .frame(minHeight: 48)
                            .background(selected ? rowSelBg : Color.clear)
                            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                        }

                        ForEach(group.catalogModels) { item in
                            let fk = HostModelPickerCore.favoriteKey(providerId: group.providerId, model: item.id)
                            let isFav = favorites.contains(fk)
                            let busyThis = enablingKey == fk
                            HStack(spacing: 6) {
                                Button {
                                    guard let onEnableCustomModel, enablingKey == nil else { return }
                                    RokBotHaptics.tick()
                                    enablingKey = fk
                                    Task {
                                        defer { enablingKey = nil }
                                        await onEnableCustomModel(group.providerId, item.id, item.displayName, item.contextWindowTokens)
                                    }
                                } label: {
                                    HStack(spacing: 9) {
                                        ModelBrandIcon(
                                            brandKey: HostModelPickerCore.resolveProfileBrandKey(
                                                model: item.id,
                                                profileName: item.displayName,
                                                providerName: group.providerName,
                                                providerBaseUrl: group.providerBaseUrl
                                            ),
                                            fallbackLabel: item.displayName,
                                            size: 28,
                                            framed: true
                                        )
                                        VStack(alignment: .leading, spacing: 2) {
                                            HStack(spacing: 5) {
                                                Text(item.displayName)
                                                    .font(.system(size: 14, weight: .medium))
                                                    .foregroundStyle(p.textPrimary)
                                                    .lineLimit(1)
                                                Text(busyThis ? "…" : L10n.t("+ 启用", "+ Add"))
                                                    .font(.system(size: 10, weight: .medium))
                                                    .foregroundStyle(indigoFg)
                                                    .padding(.horizontal, 5)
                                                    .padding(.vertical, 1.5)
                                                    .background(indigoBg)
                                                    .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                                            }
                                            Text(item.id)
                                                .font(.system(size: 11, design: .monospaced))
                                                .foregroundStyle(p.textMuted)
                                                .lineLimit(1)
                                        }
                                        Spacer(minLength: 2)
                                    }
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .disabled(isWorking || isBusy || enablingKey != nil)

                                Button {
                                    RokBotHaptics.tick()
                                    favorites = HostModelPickerCore.toggleFavorite(fk)
                                } label: {
                                    Image(systemName: isFav ? "star.fill" : "star")
                                        .font(.system(size: 14))
                                        .foregroundStyle(isFav ? Color(rokHex: "#F59E0B") : p.textMuted.opacity(0.5))
                                        .frame(width: 34, height: 34)
                                }
                                .buttonStyle(.plain)
                            }
                            .padding(.leading, 10)
                            .padding(.trailing, 4)
                            .frame(minHeight: 48)
                        }
                    }
                }

                if showCustomAdd, let customTarget, let onEnableCustomModel {
                    Text(L10n.t("自定义模型 ID", "Custom model ID"))
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundStyle(p.textMuted)
                        .padding(.horizontal, 10)
                        .padding(.top, 10)
                        .padding(.bottom, 2)
                    Button {
                        RokBotHaptics.tick()
                        let fk = HostModelPickerCore.favoriteKey(providerId: customTarget.id, model: rawQuery)
                        enablingKey = fk
                        Task {
                            defer { enablingKey = nil }
                            await onEnableCustomModel(customTarget.id, rawQuery, rawQuery, 128_000)
                        }
                    } label: {
                        HStack(spacing: 8) {
                            Text(L10n.t("+ 添加", "+ Use"))
                                .font(.system(size: 10.5, weight: .medium))
                                .foregroundStyle(indigoFg)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(indigoBg)
                                .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                            VStack(alignment: .leading, spacing: 1) {
                                Text(L10n.t("使用自定义模型 ID: \"\(rawQuery)\"", "Use custom model ID: \"\(rawQuery)\""))
                                    .font(.system(size: 13.5, weight: .medium))
                                    .foregroundStyle(p.textPrimary)
                                    .lineLimit(1)
                                Text(customTarget.name)
                                    .font(.system(size: 11))
                                    .foregroundStyle(p.textMuted)
                            }
                            Spacer()
                        }
                        .padding(.horizontal, 10)
                        .frame(minHeight: 48)
                    }
                    .buttonStyle(.plain)
                    .disabled(isWorking || isBusy || enablingKey != nil)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 6)
        }
    }
}

private struct BotModelPickerSheet: View {
    @Bindable var vm: BotDetailViewModel

    var body: some View {
        let summary = vm.modelSummary
        let effective: (route: ModelRoute?, isCustom: Bool) = summary?.effectiveRoute(forAgent: vm.agentId) ?? (route: nil, isCustom: false)
        let activeProfile = summary?.profile(for: effective.route?.profileId)
        let fallbackProfiles = vm.availableProfiles.map {
            ModelSummaryProfile(id: $0.id, name: $0.name, providerId: "default", providerName: L10n.t("默认服务", "Default"), model: $0.id)
        }

        HostModelPickerSheet(
            title: L10n.t("选择模型", "Select Model"),
            profiles: summary?.profiles ?? fallbackProfiles,
            selectedProfileId: vm.modelProfileId,
            defaultProfileId: summary?.defaultRoute?.profileId,
            allowInherit: true,
            inheritTitle: L10n.t("沿用默认路由", "Follow default route"),
            showEffort: (activeProfile?.supportedEfforts.count ?? 0) > 1,
            activeEffort: effective.route?.effort ?? "default",
            supportedEfforts: activeProfile?.supportedEfforts ?? [],
            onSelectProfile: { profId, effort in
                if let result = try? await vm.setBotModelRoute(profileId: profId, effort: profId == nil ? nil : effort) {
                    return !result.isNextTurn
                }
                return false
            },
            onSelectEffort: { effort in
                if let pid = effective.route?.profileId {
                    _ = try? await vm.setBotModelRoute(profileId: pid, effort: effort)
                }
            }
        )
    }
}

private struct GroupMembersSheet: View {
    @Bindable var vm: BotDetailViewModel
    let session: AppSessionViewModel
    let allBots: [AgentSummary]
    @Environment(\.dismiss) private var dismiss
    @Environment(\.colorScheme) private var scheme
    @State private var selected: [String] = []

    var body: some View {
        let p = RokBotPalette.forScheme(scheme)
        NavigationStack {
            List(allBots) { bot in
                let active = selected.contains(bot.id)
                Button {
                    if active {
                        if selected.count > 1 { selected.removeAll { $0 == bot.id } }
                    } else if selected.count < 6 {
                        selected.append(bot.id)
                    }
                } label: {
                    HStack(spacing: 10) {
                        AgentAvatarView(
                            agent: bot,
                            size: 28,
                            globalStyle: session.globalAvatarStyle,
                            http: session.http
                        )
                        Text(bot.name)
                            .foregroundStyle(p.textPrimary)
                        Spacer()
                        if active {
                            Image(systemName: "checkmark.circle.fill")
                                .foregroundStyle(p.accent)
                        }
                    }
                }
            }
            .navigationTitle(L10n.t("群聊成员 (最多 6 个)", "Members (max 6)"))
            .navigationBarTitleDisplayMode(.inline)
            .onAppear { selected = vm.agent?.memberIds ?? [] }
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(L10n.t("取消", "Cancel")) { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L10n.t("保存", "Save")) {
                        Task {
                            try? await vm.updateGroupMembers(selected)
                            dismiss()
                        }
                    }
                }
            }
        }
    }
}

private struct AvatarHeroPressStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.94 : 1.0)
            .animation(.spring(response: 0.26, dampingFraction: 0.6), value: configuration.isPressed)
    }
}
