import RokBotCore
import SwiftUI

// MARK: - Full-Parity Proactive Interaction Settings (Android ProactiveSettingsActivity.java parity)

struct RokBotProactiveSettingsView: View {
    var agentId: String? = nil
    var agentName: String? = nil
    let session: AppSessionViewModel
    var onOpenModels: (() -> Void)? = nil
    #if DEBUG
    var debugPreviewBundle: ProactiveSettingsBundle? = nil
    #endif

    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss

    @State private var bundle: ProactiveSettingsBundle?
    @State private var history: [ProactiveLogItem] = []
    @State private var isLoading = false
    @State private var isSaving = false
    @State private var isTesting = false
    @State private var statusLine: String = ""
    @State private var errorMessage: String?

    // Global draft fields
    @State private var gEnabled = true
    @State private var gPersonaAdapt = true
    @State private var gProactiveCallEnabled = false
    @State private var gQuietEnabled = true
    @State private var gMode = "full"
    @State private var gQuietStart = "22:30"
    @State private var gQuietEnd = "08:00"
    @State private var gMaxDailyText = "3"

    // Per-Bot draft fields
    @State private var bMode = "inherit"
    @State private var bStyle = "auto"
    @State private var bProactiveCallMode = "inherit"
    @State private var bQuietMode = "inherit"
    @State private var bQuietStart = "22:30"
    @State private var bQuietEnd = "08:00"
    @State private var bCustomHint = ""

    // Local device preference matching Android Storage.isTaskCapsuleEnabled (default OFF)
    @AppStorage("rokbot.taskCapsuleEnabled") private var showTaskCapsule = false

    private var isZh: Bool { L10n.isChinese }
    private var isPerBot: Bool { !(agentId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true) }

    private var targetBot: BotProactiveConfig? {
        guard let agentId, !agentId.isEmpty else { return nil }
        return bundle?.bots.first(where: { $0.agentId == agentId })
    }

    var body: some View {
        let _ = session.language
        let p = RokBotPalette.forScheme(scheme)
        let titleText: String = {
            if let agentId, !agentId.isEmpty {
                let display = (agentName?.isEmpty == false) ? agentName! : (targetBot?.name ?? agentId)
                return "\(display) · \(L10n.t("主动互动", "Proactive"))"
            }
            return L10n.t("主动互动设置", "Proactive Settings")
        }()

        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                if !statusLine.isEmpty {
                    Text(statusLine)
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.textSecondary)
                        .padding(.horizontal, 4)
                }

                if let errorMessage {
                    VStack(alignment: .leading, spacing: 8) {
                        Text(errorMessage)
                            .font(.system(size: 13))
                            .foregroundStyle(p.danger)
                        Button {
                            Task { await reload() }
                        } label: {
                            Text(L10n.t("重试", "Retry"))
                                .font(.system(size: 13, weight: .semibold))
                                .foregroundStyle(.white)
                                .padding(.horizontal, 14)
                                .padding(.vertical, 6)
                                .background(p.danger)
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                    }
                    .padding(14)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(p.danger.opacity(0.1))
                    .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
                }

                if isLoading && bundle == nil {
                    HStack {
                        Spacer()
                        ProgressView().tint(p.textPrimary)
                        Spacer()
                    }
                    .padding(.vertical, 48)
                } else if let bundle {
                    if isPerBot, let agentId {
                        perBotContent(agentId: agentId, bundle: bundle, palette: p)
                    } else {
                        globalContent(bundle: bundle, palette: p)
                    }
                    historyCard(palette: p)
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 10)
            .padding(.bottom, 28)
        }
        .background(p.bgPaper.ignoresSafeArea())
        .navigationTitle(titleText)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Button {
                    RokBotHaptics.tick()
                    Task { await reload() }
                } label: {
                    if isLoading {
                        ProgressView().scaleEffect(0.75).tint(p.textPrimary)
                    } else {
                        Image(systemName: "arrow.clockwise")
                            .font(.system(size: 15, weight: .medium))
                            .foregroundStyle(p.textPrimary)
                    }
                }
                .disabled(isLoading)
            }
        }
        .task {
            await reload()
        }
    }

    // MARK: - Global Mode

    @ViewBuilder
    private func globalContent(bundle: ProactiveSettingsBundle, palette p: RokBotPalette) -> some View {
        RokBotCardGroup {
            toggleRow(
                title: L10n.t("启用全局主动互动", "Enable Proactive Interactions"),
                subtitle: L10n.t("长任务阶段同步或空闲时按人设轻触达", "Task milestone updates & persona check-ins"),
                isOn: $gEnabled,
                palette: p
            )
            RokBotDivider()
            toggleRow(
                title: L10n.t("按 Bot 人设自动适配风格", "Adapt Style to Bot Persona"),
                subtitle: L10n.t("自动识别简介/记忆特征并调整语气", "Auto-detect tone & cadence from profile"),
                isOn: $gPersonaAdapt,
                palette: p
            )
            RokBotDivider()
            toggleRow(
                title: L10n.t("夜间免打扰时段", "Enable Quiet Hours"),
                subtitle: L10n.t("非阻塞主动互动将在夜间静默延后", "Pause non-blocking check-ins during quiet hours"),
                isOn: $gQuietEnabled,
                palette: p
            )
            RokBotDivider()
            toggleRow(
                title: L10n.t("允许 Bot 主动打电话", "Allow Proactive Bot Calls"),
                subtitle: L10n.t("默认关闭；开启后 Bot 遇到紧急阻塞或重要确认时会弹出电话弹窗", "Off by default; allow Bots to ring you with an incoming call popup"),
                isOn: $gProactiveCallEnabled,
                palette: p
            )
            RokBotDivider()
            toggleRow(
                title: L10n.t("显示顶部任务进度胶囊", "Show Task Progress Capsule"),
                subtitle: L10n.t("默认关闭；开启后在聊天顶栏显示悬浮任务胶囊，关闭后仍可从 Bot 详情查看任务", "Off by default; show floating task capsule in chat header; tasks remain accessible in Bot Details"),
                isOn: $showTaskCapsule,
                palette: p
            )
        }

        RokBotCardGroup {
            VStack(alignment: .leading, spacing: 12) {
                RokBotDropdownSelect(
                    title: L10n.t("默认互动模式", "Default Mode"),
                    selection: $gMode,
                    options: ProactiveModelsParser.globalModeKeys.map {
                        RokBotDropdownOption(value: $0, label: ProactiveModelsParser.modeLabel($0, isZh: isZh))
                    }
                )

                VStack(alignment: .leading, spacing: 6) {
                    Text(L10n.t("免打扰起止 (HH:MM)", "Quiet Hours Start / End"))
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(p.textSecondary)
                    HStack(spacing: 8) {
                        monoField("22:30", text: $gQuietStart, palette: p)
                        monoField("08:00", text: $gQuietEnd, palette: p)
                    }
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text(L10n.t("单 Bot 每日上限", "Max Daily Per Bot"))
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(p.textSecondary)
                    monoField("3", text: $gMaxDailyText, palette: p)
                        .keyboardType(.numberPad)
                }

                Button {
                    RokBotHaptics.tick()
                    Task { await saveGlobal(bundle: bundle) }
                } label: {
                    Text(isSaving ? L10n.t("保存中…", "Saving…") : L10n.t("保存全局配置", "Save Global Settings"))
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(p.accentText)
                        .frame(maxWidth: .infinity)
                        .frame(height: 44)
                        .background(p.accent)
                        .clipShape(Capsule())
                }
                .buttonStyle(.plain)
                .disabled(isSaving)

                if let onOpenModels {
                    Button {
                        RokBotHaptics.lightClick()
                        onOpenModels()
                    } label: {
                        Text(L10n.t("配置任务进度与主动提醒模型 ›", "Proactive & Progress Model ›"))
                            .font(.system(size: 13.5, weight: .medium))
                            .foregroundStyle(p.textPrimary)
                            .frame(maxWidth: .infinity)
                            .frame(height: 40)
                            .background(p.bgSurface2)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(16)
        }

        if !bundle.bots.isEmpty {
            Text(L10n.t("按 Bot 人设配置", "Per-Bot Persona Rules"))
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(p.textMuted)
                .padding(.horizontal, 4)

            RokBotCardGroup {
                ForEach(Array(bundle.bots.enumerated()), id: \.element.id) { idx, bot in
                    if idx > 0 { RokBotDivider() }
                    NavigationLink {
                        RokBotProactiveSettingsView(
                            agentId: bot.agentId,
                            agentName: bot.name,
                            session: session
                        )
                    } label: {
                        HStack(spacing: 10) {
                            VStack(alignment: .leading, spacing: 2) {
                                Text(bot.name)
                                    .font(.system(size: 15, weight: .semibold))
                                    .foregroundStyle(p.textPrimary)
                                    .lineLimit(1)
                                Text("\(ProactiveModelsParser.modeLabel(bot.mode, isZh: isZh)) · \(L10n.t("今日", "Today")) \(bot.dailySentCount)/\(bot.maxDaily)")
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(p.textSecondary)
                            }
                            Spacer(minLength: 6)
                            Text(isZh ? bot.persona.labelZh : bot.persona.labelEn)
                                .font(.system(size: 11.5, weight: .semibold))
                                .foregroundStyle(p.textPrimary)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 4)
                                .background(p.bgSurface2)
                                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
                            Image(systemName: "chevron.right")
                                .font(.system(size: 12, weight: .semibold))
                                .foregroundStyle(p.textMuted)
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

    // MARK: - Per-Bot Mode

    @ViewBuilder
    private func perBotContent(agentId: String, bundle: ProactiveSettingsBundle, palette p: RokBotPalette) -> some View {
        let bot = targetBot

        RokBotCardGroup {
            VStack(alignment: .leading, spacing: 6) {
                Text(L10n.t("当前人设风格识别", "Inferred Persona Style"))
                    .font(.system(size: 12))
                    .foregroundStyle(p.textSecondary)
                Text(bot.map { isZh ? $0.persona.labelZh : $0.persona.labelEn } ?? ProactiveModelsParser.archetypeLabel("executive", isZh: isZh))
                    .font(.system(size: 17, weight: .bold))
                    .foregroundStyle(p.textPrimary)
                if let bot {
                    let tone = isZh ? bot.persona.toneZh : bot.persona.toneEn
                    if !tone.isEmpty {
                        Text(tone)
                            .font(.system(size: 13))
                            .foregroundStyle(p.textSecondary)
                    }
                    let stats = [
                        "\(L10n.t("今日已发", "Sent today")) \(bot.dailySentCount)/\(bot.maxDaily)",
                        "\(L10n.t("连续未回复", "Unanswered")) \(bot.unansweredCount)",
                        bot.inQuietHours ? L10n.t("免打扰中", "Quiet hours") : nil,
                        bot.backedOff ? L10n.t("已退避", "Backed off") : nil,
                    ].compactMap { $0 }.joined(separator: " · ")
                    Text(stats)
                        .font(.system(size: 12))
                        .foregroundStyle(p.textMuted)
                        .padding(.top, 2)
                }
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }

        RokBotCardGroup {
            toggleRow(
                title: L10n.t("允许 Bot 主动打电话", "Allow Proactive Bot Calls"),
                subtitle: L10n.t("默认关闭；开启后 Bot 遇到紧急阻塞或重要确认时会弹出电话弹窗", "Off by default; allow Bots to ring you with an incoming call popup"),
                isOn: $gProactiveCallEnabled,
                palette: p
            )
            RokBotDivider()
            toggleRow(
                title: L10n.t("显示顶部任务进度胶囊", "Show Task Progress Capsule"),
                subtitle: L10n.t("默认关闭；开启后在聊天顶栏显示悬浮任务胶囊，关闭后仍可从 Bot 详情查看任务", "Off by default; show floating task capsule in chat header; tasks remain accessible in Bot Details"),
                isOn: $showTaskCapsule,
                palette: p
            )
        }

        let globalRange = bundle.defaults.quietEnabled ? "\(bundle.defaults.quietStart)–\(bundle.defaults.quietEnd)" : ""
        RokBotCardGroup {
            VStack(alignment: .leading, spacing: 12) {
                RokBotDropdownSelect(
                    title: L10n.t("互动模式", "Proactive Mode"),
                    selection: $bMode,
                    options: ProactiveModelsParser.perBotModeKeys.map {
                        RokBotDropdownOption(value: $0, label: ProactiveModelsParser.modeLabel($0, isZh: isZh))
                    }
                )

                RokBotDropdownSelect(
                    title: L10n.t("互动性格风格", "Persona Style Override"),
                    selection: $bStyle,
                    options: ProactiveModelsParser.styleKeys.map {
                        RokBotDropdownOption(value: $0, label: ProactiveModelsParser.archetypeLabel($0, isZh: isZh))
                    }
                )

                RokBotDropdownSelect(
                    title: L10n.t("主动语音来电", "Proactive Voice Calls"),
                    selection: $bProactiveCallMode,
                    options: ProactiveModelsParser.callModeKeys.map {
                        RokBotDropdownOption(
                            value: $0,
                            label: ProactiveModelsParser.proactiveCallModeLabel(
                                $0,
                                globalEnabled: bundle.defaults.proactiveCallEnabled,
                                isZh: isZh
                            )
                        )
                    }
                )

                RokBotDropdownSelect(
                    title: L10n.t("免打扰时段", "Quiet Hours Override"),
                    selection: $bQuietMode,
                    options: ProactiveModelsParser.quietModeKeys.map {
                        RokBotDropdownOption(value: $0, label: ProactiveModelsParser.quietModeLabel($0, globalRange: globalRange, isZh: isZh))
                    }
                )

                if bQuietMode == "custom" {
                    HStack(spacing: 8) {
                        monoField("22:30", text: $bQuietStart, palette: p)
                        monoField("08:00", text: $bQuietEnd, palette: p)
                    }
                }

                VStack(alignment: .leading, spacing: 6) {
                    Text(L10n.t("自定义主动提示（可选）", "Custom Proactive Hint (optional)"))
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundStyle(p.textSecondary)
                    TextField(L10n.t("例如：每天早上汇总待办优先级", "e.g. Summarize top priorities each morning"), text: $bCustomHint)
                        .font(.system(size: 14))
                        .foregroundStyle(p.textPrimary)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(p.bgSurface2)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.borderSubtle, lineWidth: 0.75))
                }

                HStack(spacing: 10) {
                    Button {
                        RokBotHaptics.tick()
                        Task { await savePerBot(agentId: agentId, bundle: bundle) }
                    } label: {
                        Text(isSaving ? L10n.t("保存中…", "Saving…") : L10n.t("保存设置", "Save"))
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(p.textPrimary)
                            .frame(maxWidth: .infinity)
                            .frame(height: 42)
                            .background(p.bgSurface2)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isSaving)

                    Button {
                        RokBotHaptics.tick()
                        Task { await triggerTest(agentId: agentId) }
                    } label: {
                        Text(isTesting ? L10n.t("测试中…", "Testing…") : L10n.t("立即测试互动", "Test Check-in"))
                            .font(.system(size: 14, weight: .semibold))
                            .foregroundStyle(p.accentText)
                            .frame(maxWidth: .infinity)
                            .frame(height: 42)
                            .background(p.accent)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(isTesting)
                }

                Button {
                    RokBotHaptics.tick()
                    Task { await triggerCallTest(agentId: agentId) }
                } label: {
                    Label(
                        L10n.t("测试来电弹窗", "Test Incoming Call Popup"),
                        systemImage: "phone.arrow.down.left.fill"
                    )
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
                    .frame(maxWidth: .infinity)
                    .frame(height: 40)
                    .background(p.bgSurface2)
                    .clipShape(Capsule())
                }
                .buttonStyle(.plain)
            }
            .padding(16)
        }
    }

    // MARK: - History

    private func historyCard(palette p: RokBotPalette) -> some View {
        RokBotCardGroup {
            VStack(alignment: .leading, spacing: 10) {
                Text(L10n.t("最近主动互动记录", "Recent Proactive History"))
                    .font(.system(size: 15, weight: .bold))
                    .foregroundStyle(p.textPrimary)

                if history.isEmpty {
                    Text(L10n.t("暂无主动互动记录", "No proactive check-ins yet"))
                        .font(.system(size: 13))
                        .foregroundStyle(p.textSecondary)
                } else {
                    ForEach(Array(history.enumerated()), id: \.element.id) { idx, item in
                        if idx > 0 { RokBotDivider() }
                        VStack(alignment: .leading, spacing: 3) {
                            let header = [
                                item.botName.isEmpty ? item.agentId : item.botName,
                                ProactiveModelsParser.archetypeLabel(item.archetype, isZh: isZh),
                                ProactiveModelsParser.decisionLabel(item.decision, isZh: isZh),
                            ].joined(separator: " · ")
                            Text(header)
                                .font(.system(size: 12.5, weight: .semibold))
                                .foregroundStyle(item.decision == "sent" ? p.textPrimary : p.textSecondary)
                            if !item.preview.isEmpty {
                                Text(item.preview)
                                    .font(.system(size: 12.5))
                                    .foregroundStyle(p.textSecondary)
                                    .lineLimit(3)
                            }
                        }
                        .padding(.vertical, 4)
                    }
                }
            }
            .padding(16)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }

    // MARK: - Components

    private func toggleRow(title: String, subtitle: String, isOn: Binding<Bool>, palette p: RokBotPalette) -> some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 2) {
                Text(title)
                    .font(.system(size: 15))
                    .foregroundStyle(p.textPrimary)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
                Text(subtitle)
                    .font(.system(size: 12))
                    .foregroundStyle(p.textSecondary)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            Toggle("", isOn: isOn)
                .labelsHidden()
                .toggleStyle(RokBotMonochromeToggleStyle())
                .accessibilityLabel(title)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
    }

    private func monoField(_ placeholder: String, text: Binding<String>, palette p: RokBotPalette) -> some View {
        TextField(placeholder, text: text)
            .font(.system(size: 14, design: .monospaced))
            .foregroundStyle(p.textPrimary)
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(p.bgSurface2)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.borderSubtle, lineWidth: 0.75))
    }

    // MARK: - Networking

    private func hydrateDrafts(from b: ProactiveSettingsBundle) {
        gEnabled = b.defaults.enabled
        gPersonaAdapt = b.defaults.personaAdapt
        gProactiveCallEnabled = b.defaults.proactiveCallEnabled
        gQuietEnabled = b.defaults.quietEnabled
        gMode = b.defaults.mode
        gQuietStart = b.defaults.quietStart
        gQuietEnd = b.defaults.quietEnd
        gMaxDailyText = String(b.defaults.maxDailyPerBot)

        if let agentId, let bot = b.bots.first(where: { $0.agentId == agentId }) {
            bMode = bot.mode
            bStyle = bot.styleOverride
            bProactiveCallMode = bot.proactiveCallMode
            bQuietMode = bot.quietMode
            bQuietStart = bot.quietStart
            bQuietEnd = bot.quietEnd
            bCustomHint = bot.customHint
        } else {
            bQuietStart = b.defaults.quietStart
            bQuietEnd = b.defaults.quietEnd
        }
    }

    private func reload() async {
        #if DEBUG
        if let preview = debugPreviewBundle {
            bundle = preview
            history = []
            hydrateDrafts(from: preview)
            statusLine = ""
            errorMessage = nil
            return
        }
        #endif
        guard !isLoading else { return }
        isLoading = true
        errorMessage = nil
        statusLine = L10n.t("正在读取配置…", "Loading proactive settings…")
        defer { isLoading = false }
        do {
            async let loadedTask = session.http.getProactiveSettings()
            async let logsTask = session.http.getProactiveHistory(agentId: agentId, limit: 25)
            let loaded = try await loadedTask
            let logs = (try? await logsTask) ?? []
            bundle = loaded
            history = logs
            hydrateDrafts(from: loaded)
            statusLine = ""
        } catch {
            statusLine = ""
            errorMessage = error.localizedDescription
        }
    }

    private func saveGlobal(bundle current: ProactiveSettingsBundle) async {
        guard !isSaving else { return }
        isSaving = true
        statusLine = L10n.t("正在保存…", "Saving…")
        defer { isSaving = false }
        let maxDaily = max(1, min(50, Int(gMaxDailyText.trimmingCharacters(in: .whitespaces)) ?? current.defaults.maxDailyPerBot))
        let payload = ProactiveModelsParser.buildGlobalUpdatePayload(
            bundle: current,
            enabled: gEnabled,
            personaAdapt: gPersonaAdapt,
            proactiveCallEnabled: gProactiveCallEnabled,
            mode: gMode,
            quietEnabled: gQuietEnabled,
            quietStart: gQuietStart,
            quietEnd: gQuietEnd,
            maxDailyPerBot: maxDaily
        )
        do {
            let updated = try await session.http.updateProactiveSettings(payload)
            bundle = updated
            hydrateDrafts(from: updated)
            statusLine = ""
            RokBotHaptics.confirm()
            session.showToast(L10n.t("已保存", "Saved"))
        } catch {
            statusLine = ""
            RokBotHaptics.reject()
            session.showToast(error.localizedDescription)
        }
    }

    private func savePerBot(agentId: String, bundle current: ProactiveSettingsBundle) async {
        guard !isSaving else { return }
        isSaving = true
        statusLine = L10n.t("正在保存…", "Saving…")
        defer { isSaving = false }
        let payload = ProactiveModelsParser.buildPerBotUpdatePayload(
            bundle: current,
            agentId: agentId,
            mode: bMode,
            styleOverride: bStyle,
            proactiveCallMode: bProactiveCallMode,
            quietMode: bQuietMode,
            quietStart: bQuietStart,
            quietEnd: bQuietEnd,
            customHint: bCustomHint
        )
        do {
            let updated = try await session.http.updateProactiveSettings(payload)
            bundle = updated
            hydrateDrafts(from: updated)
            statusLine = ""
            RokBotHaptics.confirm()
            session.showToast(L10n.t("已保存", "Saved"))
        } catch {
            statusLine = ""
            RokBotHaptics.reject()
            session.showToast(error.localizedDescription)
        }
    }

    private func triggerTest(agentId: String) async {
        guard !isTesting else { return }
        isTesting = true
        session.showToast(L10n.t("正在测试主动互动…", "Testing proactive check-in…"))
        defer { isTesting = false }
        do {
            let res = try await session.http.triggerProactiveCheckIn(agentId: agentId, promptHint: bCustomHint)
            let msg: String
            if res.decision == "sent" && !res.preview.isEmpty {
                msg = "\(L10n.t("已发送: ", "Sent: "))\(res.preview)"
            } else {
                msg = ProactiveModelsParser.decisionLabel(res.decision, isZh: isZh)
            }
            RokBotHaptics.confirm()
            session.showToast(msg)
            await reload()
        } catch {
            RokBotHaptics.reject()
            session.showToast(error.localizedDescription)
        }
    }

    private func triggerCallTest(agentId: String) async {
        do {
            _ = try await session.http.triggerProactiveCall(
                agentId: agentId,
                reason: L10n.t("这是一次主动语音来电测试", "This is a test proactive voice call"),
                test: true
            )
            RokBotHaptics.confirm()
            session.showToast(L10n.t("正在发起测试来电…", "Starting test call…"))
        } catch {
            RokBotHaptics.reject()
            session.showToast(error.localizedDescription)
        }
    }
}
