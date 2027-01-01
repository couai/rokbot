import RokBotCore
import SwiftUI

// MARK: - Magpie-Style Bot Context Window Inspector (Android BotContextActivity.java parity)

struct ContextInspectorView: View {
    let agentId: String
    var agentName: String = ""
    let session: AppSessionViewModel

    @Environment(\.colorScheme) private var scheme
    @Environment(\.dismiss) private var dismiss

    @State private var snapshot: ContextWindowSnapshot?
    @State private var isLoading = false
    @State private var loadGeneration: UInt64 = 0
    @State private var reloadTask: Task<Void, Never>?
    @State private var isCompacting = false
    @State private var isSlimming = false
    @State private var busyWorkerId: String?
    @State private var errorMessage: String?
    @State private var selectedCategory = "all"
    @State private var chartMode = "treemap" // "treemap" | "grid"
    @State private var selectedWorkerId: String?
    @State private var showCompactConfirm = false
    @State private var showScopedCompactDialog = false
    @State private var inspectingItem: ContextWindowItem?

    private var isZh: Bool { L10n.isChinese }

    private var sysColor: Color { Color(rokHex: "#9333EA") }
    private var toolsColor: Color { Color(rokHex: "#0EA5E9") }
    private var toolResColor: Color { Color(rokHex: "#EA580C") }
    private var convColor: Color { Color(rokHex: "#4F46E5") }

    var body: some View {
        let _ = session.language
        let p = RokBotPalette.forScheme(scheme)
        let titleName = agentName.isEmpty ? (snapshot?.agentName.isEmpty == false ? snapshot!.agentName : agentId) : agentName

        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if isLoading && snapshot == nil {
                        HStack {
                            Spacer()
                            ProgressView().tint(p.textPrimary)
                            Spacer()
                        }
                        .padding(.vertical, 52)
                    } else if let errorMessage, snapshot == nil {
                        VStack(alignment: .leading, spacing: 10) {
                            Text(errorMessage)
                                .font(.system(size: 13.5))
                                .foregroundStyle(p.danger)
                            Button {
                                Task { await reload() }
                            } label: {
                                Text(L10n.t("重试", "Retry"))
                                    .font(.system(size: 13.5, weight: .semibold))
                                    .foregroundStyle(.white)
                                    .padding(.horizontal, 16)
                                    .padding(.vertical, 8)
                                    .background(p.danger)
                                    .clipShape(Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                        .padding(16)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(p.danger.opacity(0.1))
                        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
                    } else if let snap = snapshot {
                        if !snap.workers.isEmpty {
                            aggregateAndSwitcher(snap: snap, palette: p)
                        }
                        let activeWorker = selectedWorkerId.flatMap { id in snap.workers.first(where: { $0.subagentId == id }) }
                        let displaySnap = activeWorker.map { workerDisplaySnapshot(base: snap, worker: $0) } ?? snap
                        summaryCard(snap: displaySnap, activeWorker: activeWorker, palette: p)
                        compactionCard(snap: snap, palette: p)
                        if let bloat = snap.legacyToolBloat, bloat.toolEntries > 0, activeWorker == nil {
                            legacySlimCard(bloat: bloat, palette: p)
                        }
                        if !snap.workers.isEmpty {
                            workerContextsCard(workers: snap.workers, palette: p)
                        }
                        contentExplorerCard(snap: displaySnap, palette: p)
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 10)
                .padding(.bottom, 28)
            }
            .background(p.bgPaper.ignoresSafeArea())
            .navigationTitle("\(titleName) · \(L10n.t("上下文窗口", "Context"))")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { dismiss() }
                }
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
            .confirmationDialog(
                L10n.t("选择压缩范围", "Choose Compaction Scope"),
                isPresented: $showScopedCompactDialog,
                titleVisibility: .visible
            ) {
                Button(L10n.t("仅压缩主线程", "Compact Main Only")) {
                    Task { await executeForceCompact(scope: "main") }
                }
                Button(L10n.t("仅压缩子线程", "Compact Workers Only")) {
                    Task { await executeForceCompact(scope: "workers") }
                }
                Button(L10n.t("压缩主线程并清理空闲子线程", "Compact Main & Reset Idle Workers"), role: .destructive) {
                    Task { await executeForceCompact(scope: "all", resetIdleWorkers: true) }
                }
                Button(L10n.t("取消", "Cancel"), role: .cancel) {}
            }
            .alert(L10n.t("手动强制压缩上下文？", "Force Compact Context?"), isPresented: $showCompactConfirm) {
                Button(L10n.t("立即压缩", "Compact Now"), role: .destructive) {
                    Task { await executeForceCompact() }
                }
                Button(L10n.t("取消", "Cancel"), role: .cancel) {}
            } message: {
                let running = snapshot?.isRunning == true
                Text(running
                     ? L10n.t("当前 Bot 正在执行任务。强制压缩将立即中断当前任务并生成上下文摘要（原始对话记录会保留，会消耗少量模型 Token）。确定继续吗？", "This Bot is currently running. Force compaction will interrupt the active task and summarize the context (original transcript is preserved). Continue?")
                     : L10n.t("将忽略后端自动压缩阈值与空闲等待时间，立即对此 Bot 执行上下文摘要压缩（原始对话记录会保留，会消耗少量模型 Token）。确定压缩吗？", "This ignores the auto-compaction threshold and idle wait, and compacts this Bot's context immediately (original transcript is preserved). Continue?"))
            }
            .sheet(item: $inspectingItem) { item in
                contextItemDetailSheet(item: item, palette: p)
            }
            .task {
                await reload()
            }
            .onDisappear {
                reloadTask?.cancel()
                reloadTask = nil
                loadGeneration &+= 1
                isLoading = false
            }
        }
    }

    // MARK: - Card 1: Summary + Prompt Cache + Treemap/Grid + Threshold Bar

    private func summaryCard(snap: ContextWindowSnapshot, activeWorker: ContextWorkerSnapshot? = nil, palette p: RokBotPalette) -> some View {
        let live = snap.source == "live" || snap.inFlight
        let srcColor = (snap.compaction.compacting || isCompacting) ? p.warning : (live ? p.success : p.blueAccent)
        let hColor = healthColor(snap.health, palette: p)

        return RokBotCardGroup {
            VStack(alignment: .leading, spacing: 10) {
                // Model + Source pill
                HStack(spacing: 8) {
                    let modelText: String = {
                        let base = snap.model.isEmpty ? L10n.t("未指定模型", "No model") : snap.model
                        return snap.providerName.isEmpty ? base : "\(snap.providerName) / \(base)"
                    }()
                    Text(modelText)
                        .font(.system(size: 12.5))
                        .foregroundStyle(p.textSecondary)
                        .lineLimit(1)
                    Spacer()
                    badgePill(
                        "● \(ContextWindowFormatting.sourceLabel(snap.source, inFlight: snap.inFlight, compacting: snap.compaction.compacting || isCompacting, isZh: isZh))",
                        color: srcColor
                    )
                }

                // Used label + health pill
                HStack(spacing: 8) {
                    Text(activeWorker == nil ? L10n.t("已用上下文", "Used Context") : L10n.t("子线程已用上下文", "Worker Used Context"))
                        .font(.system(size: 13))
                        .foregroundStyle(p.textSecondary)
                    badgePill(ContextWindowFormatting.healthLabel(snap.health, isZh: isZh), color: hColor)
                }
                if let w = activeWorker, let ut = w.usageTotals {
                    let costStr = ut.costUsd.map { String(format: " · $%.4f", $0) } ?? ""
                    Text(L10n.t("累计消耗 \(ContextWindowFormatting.formatTokens(ut.total)) tokens（\(ut.requests) 次）\(costStr)", "Total \(ContextWindowFormatting.formatTokens(ut.total)) tokens (\(ut.requests) req)\(costStr)"))
                        .font(.system(size: 11.5).monospacedDigit())
                        .foregroundStyle(p.textMuted)
                }

                // Hero numbers
                HStack(alignment: .firstTextBaseline, spacing: 4) {
                    Text(ContextWindowFormatting.formatTokens(snap.usedTokens))
                        .font(.system(size: 28, weight: .bold))
                        .monospacedDigit()
                        .foregroundStyle(p.textPrimary)
                    Text(snap.contextWindowTokens > 0
                         ? "/ \(ContextWindowFormatting.formatTokens(snap.contextWindowTokens)) token"
                         : "tokens")
                        .font(.system(size: 14))
                        .monospacedDigit()
                        .foregroundStyle(p.textSecondary)
                }

                // Subline
                let subline: String = {
                    if snap.contextWindowTokens > 0 {
                        var s = "\(L10n.t("已用", "Used")) \(ContextWindowFormatting.formatPercent(snap.usagePercent))"
                        if snap.estimatedRemainingRequests >= 0 {
                            s += " · " + (isZh ? "约还能容纳 \(snap.estimatedRemainingRequests) 个请求" : "~\(snap.estimatedRemainingRequests) requests left")
                        }
                        return s
                    }
                    return L10n.t("模型上下文窗口未知，按当前消息估算", "Model context window unknown")
                }()
                Text(subline)
                    .font(.system(size: 12))
                    .foregroundStyle(p.textMuted)

                // Prompt Cache block
                if snap.promptCache.supported || snap.promptCache.cacheReadTokens > 0 {
                    VStack(alignment: .leading, spacing: 5) {
                        Text(L10n.t("提示词缓存", "Prompt Cache"))
                            .font(.system(size: 12.5))
                            .foregroundStyle(p.textSecondary)
                        HStack(alignment: .firstTextBaseline, spacing: 4) {
                            Text(ContextWindowFormatting.formatPercent(snap.promptCache.hitRatePercent))
                                .font(.system(size: 22, weight: .bold))
                                .monospacedDigit()
                                .foregroundStyle(p.textPrimary)
                            Text(L10n.t("命中", "hit"))
                                .font(.system(size: 12.5))
                                .foregroundStyle(p.textSecondary)
                        }
                        let cacheRatio = min(1.0, max(0.0, snap.promptCache.hitRatePercent / 100.0))
                        GeometryReader { geo in
                            ZStack(alignment: .leading) {
                                Capsule().fill(p.borderSubtle).frame(height: 6)
                                if cacheRatio > 0 {
                                    Capsule().fill(p.success)
                                        .frame(width: max(3, geo.size.width * cacheRatio), height: 6)
                                }
                            }
                        }
                        .frame(height: 6)

                        let cacheDetail = isZh
                            ? "缓存读取 \(ContextWindowFormatting.formatTokens(snap.promptCache.cacheReadTokens)) · 缓存写入 \(ContextWindowFormatting.formatTokens(snap.promptCache.cacheWriteTokens))"
                            : "Cache read \(ContextWindowFormatting.formatTokens(snap.promptCache.cacheReadTokens)) · write \(ContextWindowFormatting.formatTokens(snap.promptCache.cacheWriteTokens))"
                        Text(snap.inFlight ? "\(cacheDetail) · \(L10n.t("上一个请求的 · 本次请求进行中", "Previous request · in progress"))" : cacheDetail)
                            .font(.system(size: 11.5))
                            .foregroundStyle(p.textMuted)
                    }
                    .padding(.top, 4)
                }

                // Visual chart (Treemap / 10x6 Grid)
                if chartMode == "grid" {
                    gridChart(snap: snap, palette: p)
                } else {
                    treemapChart(snap: snap, palette: p)
                }

                // Strictly proportional Compaction Threshold Bar (0 width when used == 0)
                thresholdBar(snap: snap, palette: p)

                // Segmented switcher + legend header
                HStack {
                    Text(L10n.t("分布明细", "Breakdown"))
                        .font(.system(size: 12.5, weight: .bold))
                        .foregroundStyle(p.textSecondary)
                    Spacer()
                    RokBotSegmentedTabs(
                        options: [
                            RokBotSegmentedTabOption(value: "treemap", label: L10n.t("区块", "Blocks")),
                            RokBotSegmentedTabOption(value: "grid", label: L10n.t("网格", "Grid")),
                        ],
                        selection: $chartMode,
                        accentColor: p.textPrimary,
                        isCompact: true
                    )
                    .frame(width: 124)
                }
                .padding(.top, 2)

                let bd = snap.breakdown
                legendRow(color: sysColor, category: "system", label: L10n.t("系统提示词", "System Prompt"), tokens: bd.systemTokens, count: bd.systemCount, palette: p)
                legendRow(color: toolsColor, category: "tools", label: L10n.t("工具", "Tools"), tokens: bd.toolsTokens, count: bd.toolsCount, palette: p)
                legendRow(color: toolResColor, category: "tool_results", label: L10n.t("工具结果", "Tool Results"), tokens: bd.toolResultsTokens, count: bd.toolResultsCount, palette: p)
                legendRow(color: convColor, category: "conversation", label: L10n.t("会话内容", "Conversation"), tokens: bd.conversationTokens, count: bd.conversationCount, palette: p)
                legendRow(color: p.textMuted, category: "all", label: L10n.t("剩余空间", "Remaining"), tokens: bd.remainingTokens, count: nil, palette: p)
            }
            .padding(16)
        }
    }

    private func treemapChart(snap: ContextWindowSnapshot, palette p: RokBotPalette) -> some View {
        let bd = snap.breakdown
        let usedSum = max(Int64(0), bd.systemTokens + bd.toolsTokens + bd.toolResultsTokens + bd.conversationTokens)
        let cap = max(Int64(1), max(snap.contextWindowTokens, usedSum))
        let slices: [(String, Int64, Color)] = [
            ("system", bd.systemTokens, sysColor),
            ("tools", bd.toolsTokens, toolsColor),
            ("tool_results", bd.toolResultsTokens, toolResColor),
            ("conversation", bd.conversationTokens, convColor),
        ].filter { $0.1 > 0 }

        return GeometryReader { geo in
            let w = geo.size.width
            let h = geo.size.height
            let usedFrac = snap.contextWindowTokens > 0
                ? min(1.0, max(0.0, Double(usedSum) / Double(cap)))
                : (usedSum > 0 ? 1.0 : 0.0)
            let leftW = w * usedFrac
            let rightW = max(0, w - leftW - (leftW > 0 && usedFrac < 1 ? 3 : 0))

            HStack(spacing: 3) {
                if leftW > 0 {
                    VStack(spacing: 2) {
                        ForEach(slices, id: \.0) { cat, tok, col in
                            let f = Double(tok) / Double(max(Int64(1), usedSum))
                            Button {
                                RokBotHaptics.tick()
                                selectedCategory = (selectedCategory == cat) ? "all" : cat
                            } label: {
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(col.opacity(selectedCategory == "all" || selectedCategory == cat ? 0.92 : 0.35))
                                    .frame(maxWidth: .infinity)
                                    .frame(height: max(6, (h - CGFloat(max(0, slices.count - 1)) * 2) * f))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                    .frame(width: max(8, leftW), height: h)
                }

                if rightW > 4 || usedSum == 0 {
                    Button {
                        RokBotHaptics.tick()
                        selectedCategory = "all"
                    } label: {
                        ZStack {
                            RoundedRectangle(cornerRadius: 8, style: .continuous)
                                .fill(p.bgSurface2)
                                .overlay(RoundedRectangle(cornerRadius: 8, style: .continuous).stroke(p.borderSubtle, lineWidth: 0.8))
                            VStack(spacing: 2) {
                                Text(L10n.t("剩余空间", "Remaining"))
                                    .font(.system(size: 11, weight: .medium))
                                    .foregroundStyle(p.textMuted)
                                if snap.contextWindowTokens > 0 {
                                    Text(ContextWindowFormatting.formatTokens(bd.remainingTokens))
                                        .font(.system(size: 12, weight: .bold))
                                        .monospacedDigit()
                                        .foregroundStyle(p.textSecondary)
                                }
                            }
                        }
                    }
                    .buttonStyle(.plain)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .frame(height: 118)
    }

    private func gridChart(snap: ContextWindowSnapshot, palette p: RokBotPalette) -> some View {
        let totalCells = 60 // 10 x 6
        let bd = snap.breakdown
        let cap = max(Int64(1), max(snap.contextWindowTokens, snap.usedTokens))
        let catCounts: [(Color, Int)] = [
            (sysColor, Int((Double(bd.systemTokens) / Double(cap) * Double(totalCells)).rounded())),
            (toolsColor, Int((Double(bd.toolsTokens) / Double(cap) * Double(totalCells)).rounded())),
            (toolResColor, Int((Double(bd.toolResultsTokens) / Double(cap) * Double(totalCells)).rounded())),
            (convColor, Int((Double(bd.conversationTokens) / Double(cap) * Double(totalCells)).rounded())),
        ]
        var cellColors: [Color] = []
        for (col, cnt) in catCounts where cnt > 0 {
            for _ in 0..<min(cnt, totalCells - cellColors.count) {
                cellColors.append(col)
            }
        }
        while cellColors.count < totalCells {
            cellColors.append(p.bgSurface2)
        }
        return LazyVGrid(columns: Array(repeating: GridItem(.flexible(), spacing: 4), count: 10), spacing: 4) {
            ForEach(0..<totalCells, id: \.self) { idx in
                RoundedRectangle(cornerRadius: 3, style: .continuous)
                    .fill(cellColors[idx])
                    .frame(height: 14)
            }
        }
        .padding(.vertical, 6)
    }

    private func thresholdBar(snap: ContextWindowSnapshot, palette p: RokBotPalette) -> some View {
        let ratio = snap.safeUsageRatio
        let hasWindow = snap.contextWindowTokens > 0
        let thRatio: Double? = (hasWindow && snap.compaction.enabled && snap.compaction.thresholdTokens > 0)
            ? min(1.0, max(0.0, Double(snap.compaction.thresholdTokens) / Double(snap.contextWindowTokens)))
            : nil
        let fillCol = healthColor(snap.health, palette: p)

        return VStack(alignment: .leading, spacing: 4) {
            GeometryReader { geo in
                let w = geo.size.width
                ZStack(alignment: .leading) {
                    Capsule().fill(p.bgSurface2).frame(height: 8)
                    if ratio > 0 {
                        Capsule().fill(fillCol)
                            .frame(width: max(4, w * ratio), height: 8)
                    }
                    if let thRatio {
                        Rectangle()
                            .fill(p.danger)
                            .frame(width: 2, height: 14)
                            .offset(x: min(max(0, w * thRatio - 1), max(0, w - 2)))
                    }
                }
            }
            .frame(height: 14)

            if let _ = thRatio {
                HStack {
                    Text(ContextWindowFormatting.formatPercent(snap.usagePercent))
                        .font(.system(size: 11, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(p.textSecondary)
                    Spacer()
                    Text("\(L10n.t("阈值", "Threshold")) \(ContextWindowFormatting.formatTokens(snap.compaction.thresholdTokens))")
                        .font(.system(size: 11, weight: .semibold))
                        .monospacedDigit()
                        .foregroundStyle(p.danger)
                }
            }
        }
    }

    private func legendRow(color: Color, category: String, label: String, tokens: Int64, count: Int?, palette p: RokBotPalette) -> some View {
        Button {
            RokBotHaptics.tick()
            selectedCategory = category
        } label: {
            HStack(spacing: 8) {
                RoundedRectangle(cornerRadius: 2.5, style: .continuous)
                    .fill(color)
                    .frame(width: 9, height: 9)
                Text(count.map { "\(label) (\($0))" } ?? label)
                    .font(.system(size: 12.5, weight: selectedCategory == category ? .semibold : .regular))
                    .foregroundStyle(selectedCategory == category ? p.textPrimary : p.textSecondary)
                Spacer()
                Text(ContextWindowFormatting.formatTokens(tokens))
                    .font(.system(size: 12.5, weight: .bold))
                    .monospacedDigit()
                    .foregroundStyle(p.textPrimary)
            }
            .padding(.vertical, 2)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    // MARK: - Card 2: Backend Compaction Policy + Force Compact

    private func compactionCard(snap: ContextWindowSnapshot, palette p: RokBotPalette) -> some View {
        let comp = snap.compaction
        let busy = isCompacting || comp.compacting

        return RokBotCardGroup {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(L10n.t("后端上下文压缩策略", "Backend Compaction Policy"))
                        .font(.system(size: 15, weight: .bold))
                        .foregroundStyle(p.textPrimary)
                    Spacer()
                    badgePill(
                        comp.enabled ? L10n.t("自动压缩已启用", "Auto On") : L10n.t("自动压缩已关闭", "Auto Off"),
                        color: comp.enabled ? p.success : p.textMuted
                    )
                }

                Text("\(L10n.t("当前压缩阈值：", "Compaction threshold: "))\(ContextWindowFormatting.formatThresholdDetail(comp, isZh: isZh))")
                    .font(.system(size: 13.5))
                    .foregroundStyle(p.textPrimary)

                if comp.enabled {
                    let capSuffix = comp.capTokens > 0
                        ? " · \(L10n.t("保护上限", "Cap")) \(ContextWindowFormatting.formatTokens(comp.capTokens))"
                        : ""
                    Text("\(ContextWindowFormatting.formatIdleDelay(comp.idleMs, isZh: isZh))\(capSuffix)")
                        .font(.system(size: 12))
                        .foregroundStyle(p.textSecondary)
                }

                if comp.lastCompactedAt > 0 {
                    let df: DateFormatter = {
                        let f = DateFormatter()
                        f.dateFormat = "MM-dd HH:mm"
                        return f
                    }()
                    let timeStr = df.string(from: Date(timeIntervalSince1970: Double(comp.lastCompactedAt) / 1000.0))
                    let before = comp.lastCompactedBeforeTokens > 0
                        ? (isZh ? "（压缩前 \(ContextWindowFormatting.formatTokens(comp.lastCompactedBeforeTokens))）" : " (was \(ContextWindowFormatting.formatTokens(comp.lastCompactedBeforeTokens)))")
                        : ""
                    Text("\(L10n.t("上次压缩：", "Last compacted: "))\(timeStr)\(before)")
                        .font(.system(size: 12))
                        .foregroundStyle(p.textMuted)
                }

                if let wp = comp.workerPolicy {
                    Text(L10n.t(
                        "子线程策略：\(Int(wp.resumeThresholdPercent.rounded()))% 续接 / \(Int(wp.stepThresholdPercent.rounded()))% 步前自动压缩\(wp.idleCompactionEnabled ? " · 闲置自动压缩" : "")\(wp.overflowRetryEnabled ? " · 溢出自动重试" : "")",
                        "Worker policy: \(Int(wp.resumeThresholdPercent.rounded()))% resume / \(Int(wp.stepThresholdPercent.rounded()))% step compact\(wp.idleCompactionEnabled ? " · idle compact" : "")\(wp.overflowRetryEnabled ? " · overflow retry" : "")"
                    ))
                    .font(.system(size: 11.5))
                    .foregroundStyle(p.textMuted)
                }

                Button {
                    guard !busy else { return }
                    RokBotHaptics.tick()
                    if !snap.workers.isEmpty {
                        showScopedCompactDialog = true
                    } else {
                        showCompactConfirm = true
                    }
                } label: {
                    Text(busy
                         ? L10n.t("正在压缩上下文…", "Compacting context…")
                         : L10n.t("手动强制压缩上下文", "Force Compact Context"))
                        .font(.system(size: 14.5, weight: .semibold))
                        .foregroundStyle(p.accentText)
                        .frame(maxWidth: .infinity)
                        .frame(height: 44)
                        .background(p.accent)
                        .clipShape(Capsule())
                        .opacity(busy ? 0.6 : 1.0)
                }
                .buttonStyle(.plain)
                .disabled(busy)
            }
            .padding(16)
        }
    }

    // MARK: - Card 3: Filterable Content Explorer

    private func contentExplorerCard(snap: ContextWindowSnapshot, palette p: RokBotPalette) -> some View {
        let bd = snap.breakdown
        let filters: [(String, String)] = [
            ("all", "\(L10n.t("全部", "All")) (\(snap.items.count))"),
            ("system", "\(L10n.t("系统提示词", "System")) (\(bd.systemCount))"),
            ("tools", "\(L10n.t("工具", "Tools")) (\(bd.toolsCount))"),
            ("tool_results", "\(L10n.t("工具结果", "Tool Results")) (\(bd.toolResultsCount))"),
            ("conversation", "\(L10n.t("会话内容", "Conversation")) (\(bd.conversationCount))"),
        ]
        let visible = snap.items.filter { selectedCategory == "all" || $0.category == selectedCategory }

        return RokBotCardGroup {
            VStack(alignment: .leading, spacing: 10) {
                Text(L10n.t("上下文内容", "Context Content"))
                    .font(.system(size: 15, weight: .bold))
                    .foregroundStyle(p.textPrimary)

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 8) {
                        ForEach(filters, id: \.0) { key, label in
                            let active = selectedCategory == key
                            Button {
                                RokBotHaptics.tick()
                                selectedCategory = key
                            } label: {
                                Text(label)
                                    .font(.system(size: 12.5, weight: active ? .semibold : .regular))
                                    .foregroundStyle(active ? p.accentText : p.textSecondary)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 6)
                                    .background(active ? p.accent : p.bgSurface2)
                                    .clipShape(Capsule())
                                    .overlay(Capsule().stroke(active ? Color.clear : p.borderSubtle, lineWidth: 0.8))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                if visible.isEmpty {
                    Text(L10n.t("该分类下暂无上下文内容", "No context items in this category"))
                        .font(.system(size: 13))
                        .foregroundStyle(p.textMuted)
                        .padding(.vertical, 8)
                } else {
                    ForEach(visible) { item in
                        Button {
                            RokBotHaptics.lightClick()
                            inspectingItem = item
                        } label: {
                            VStack(alignment: .leading, spacing: 4) {
                                HStack(spacing: 8) {
                                    Circle()
                                        .fill(categoryColor(item.category))
                                        .frame(width: 8, height: 8)
                                    Text(item.title.isEmpty ? ContextWindowFormatting.categoryLabel(item.category, isZh: isZh) : item.title)
                                        .font(.system(size: 13.5, weight: .semibold))
                                        .foregroundStyle(p.textPrimary)
                                        .lineLimit(1)
                                    Spacer()
                                    Text("\(ContextWindowFormatting.formatTokens(item.tokens)) tok")
                                        .font(.system(size: 11.5, weight: .bold))
                                        .monospacedDigit()
                                        .foregroundStyle(p.textSecondary)
                                }
                                if !item.preview.isEmpty {
                                    Text(item.preview)
                                        .font(.system(size: 12))
                                        .foregroundStyle(p.textSecondary)
                                        .lineLimit(3)
                                        .multilineTextAlignment(.leading)
                                }
                            }
                            .padding(12)
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .background(p.bgSurface2)
                            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.borderSubtle, lineWidth: 0.8))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .padding(16)
        }
    }

    private func contextItemDetailSheet(item: ContextWindowItem, palette p: RokBotPalette) -> some View {
        let title = item.title.isEmpty ? ContextWindowFormatting.categoryLabel(item.category, isZh: isZh) : item.title
        let bodyText = item.content.isEmpty ? item.preview : item.content
        let meta = "\(ContextWindowFormatting.categoryLabel(item.category, isZh: isZh)) · \(ContextWindowFormatting.formatTokens(item.tokens)) tokens · \(item.charCount)\(isZh ? " 字符" : " chars")\(item.truncated ? (isZh ? "（已截断）" : " (truncated)") : "")"

        return NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 10) {
                    Text(meta)
                        .font(.system(size: 12))
                        .foregroundStyle(p.textMuted)
                    Text(bodyText)
                        .font(.system(size: 13, design: .monospaced))
                        .foregroundStyle(p.textPrimary)
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .padding(16)
            }
            .background(p.bgPaper.ignoresSafeArea())
            .navigationTitle(title)
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { inspectingItem = nil }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L10n.t("复制内容", "Copy")) {
                        UIPasteboard.general.string = bodyText
                        RokBotHaptics.confirm()
                        session.showToast(L10n.t("已复制内容", "Copied"))
                    }
                }
            }
        }
    }

    // MARK: - Helpers

    private func badgePill(_ text: String, color: Color) -> some View {
        Text(text)
            .font(.system(size: 11.5, weight: .bold))
            .foregroundStyle(color)
            .padding(.horizontal, 8)
            .padding(.vertical, 3)
            .background(color.opacity(scheme == .dark ? 0.2 : 0.12))
            .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
    }

    private func healthColor(_ health: String, palette p: RokBotPalette) -> Color {
        switch health {
        case "over_threshold": return p.danger
        case "near_threshold", "elevated": return p.warning
        case "unknown": return p.textMuted
        default: return p.success
        }
    }

    private func categoryColor(_ category: String) -> Color {
        switch category {
        case "system": return sysColor
        case "tools": return toolsColor
        case "tool_results": return toolResColor
        default: return convColor
        }
    }

    private func startReload(workerId: String? = nil) {
        reloadTask?.cancel()
        loadGeneration &+= 1
        let gen = loadGeneration
        let targetWorker = workerId ?? selectedWorkerId
        isLoading = true
        errorMessage = nil

        let task = Task { @MainActor in
            defer {
                if loadGeneration == gen {
                    isLoading = false
                    reloadTask = nil
                }
            }
            do {
                let json = try await session.http.getContextInspection(
                    agentId: agentId,
                    includeItems: true,
                    workerId: targetWorker
                )
                guard !Task.isCancelled, loadGeneration == gen else { return }
                snapshot = ContextWindowParser.parse(json)
            } catch {
                guard !Task.isCancelled, loadGeneration == gen, !(error is CancellationError) else { return }
                errorMessage = error.localizedDescription
            }
        }
        reloadTask = task
    }

    private func reload(workerId: String? = nil) async {
        startReload(workerId: workerId)
        if let task = reloadTask {
            await withTaskCancellationHandler {
                await task.value
            } onCancel: {
                Task { @MainActor in
                    task.cancel()
                }
            }
        }
    }

    private func executeForceCompact(scope: String? = nil, resetIdleWorkers: Bool? = nil) async {
        guard !isCompacting else { return }
        isCompacting = true
        defer { isCompacting = false }
        do {
            let res = try await session.http.compactContext(
                agentId: agentId,
                force: true,
                scope: scope,
                resetIdleWorkers: resetIdleWorkers
            )
            let msg = res["message"]?.text
            RokBotHaptics.confirm()
            let fallbackMsg: String = {
                if scope == "workers" { return L10n.t("全部子线程已压缩", "All workers compacted") }
                if scope == "all" { return L10n.t("主线程已压缩并清理空闲子线程", "Main compacted & idle workers reset") }
                return L10n.t("上下文已压缩", "Context compacted")
            }()
            session.showToast(msg?.isEmpty == false ? msg! : fallbackMsg)
            if scope == "all" {
                selectedWorkerId = nil
            }
            if let snapJson = res["snapshot"], snapJson.object != nil {
                snapshot = ContextWindowParser.parse(snapJson)
            } else {
                await reload(workerId: scope == "all" ? nil : selectedWorkerId)
            }
        } catch {
            RokBotHaptics.reject()
            session.showToast(L10n.t("压缩失败: \(error.localizedDescription)", "Compaction failed: \(error.localizedDescription)"))
        }
    }

    @ViewBuilder
    private func aggregateAndSwitcher(snap: ContextWindowSnapshot, palette p: RokBotPalette) -> some View {
        let agg = snap.aggregate
        let mainPct = Int((agg?.mainUsagePercent ?? snap.usagePercent).rounded())
        let wCount = agg?.workerCount ?? snap.workers.count
        let activeCount = agg?.activeWorkerCount ?? snap.workers.filter { $0.status == "running" }.count
        let maxPct = Int((agg?.maxUsagePercent ?? max(snap.usagePercent, snap.workers.map(\.usagePercent).max() ?? 0)).rounded())
        let totalUsed = agg?.totalUsedTokens ?? (snap.usedTokens + snap.workers.reduce(0) { $0 + $1.usedTokens })

        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text(L10n.t("主 \(mainPct)% · 子线程 \(wCount)（运行 \(activeCount)）· 最高 \(maxPct)%", "Main \(mainPct)% · \(wCount) workers (\(activeCount) active) · Max \(maxPct)%"))
                    .font(.system(size: 11.5, weight: .semibold).monospacedDigit())
                    .foregroundStyle(maxPct >= 90 ? p.danger : (maxPct >= 75 ? p.warning : p.textSecondary))
                Spacer()
                Text(ContextWindowFormatting.formatTokens(totalUsed))
                    .font(.system(size: 11).monospacedDigit())
                    .foregroundStyle(p.textMuted)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .background(p.bgCard)
            .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(p.borderSubtle, lineWidth: 1))

            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 8) {
                    let mainActive = selectedWorkerId == nil
                    Button {
                        RokBotHaptics.tick()
                        reloadTask?.cancel()
                        reloadTask = nil
                        loadGeneration &+= 1
                        isLoading = false
                        selectedWorkerId = nil
                    } label: {
                        Text(L10n.t("主线程 \(mainPct)%", "Main \(mainPct)%"))
                            .font(.system(size: 12, weight: .semibold).monospacedDigit())
                            .foregroundStyle(mainActive ? p.accentText : p.textPrimary)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(mainActive ? p.accent : p.bgCard)
                            .clipShape(Capsule())
                            .overlay(Capsule().stroke(mainActive ? Color.clear : p.borderSubtle, lineWidth: 1))
                    }
                    .buttonStyle(.plain)

                    ForEach(snap.workers) { w in
                        let active = selectedWorkerId == w.subagentId
                        let label = String((w.promptPreview.isEmpty ? w.subagentType : w.promptPreview).prefix(12))
                        Button {
                            RokBotHaptics.tick()
                            selectedWorkerId = w.subagentId
                            startReload(workerId: w.subagentId)
                        } label: {
                            HStack(spacing: 4) {
                                Text(label).lineLimit(1)
                                if w.isSticky {
                                    Text("Sticky")
                                        .font(.system(size: 9.5, weight: .bold))
                                        .padding(.horizontal, 4)
                                        .padding(.vertical, 1)
                                        .background((active ? Color.white : p.accent).opacity(0.2))
                                        .clipShape(Capsule())
                                }
                                Text("\(Int(w.usagePercent.rounded()))%")
                                    .monospacedDigit()
                                    .opacity(0.9)
                            }
                            .font(.system(size: 12, weight: .semibold))
                            .foregroundStyle(active ? p.accentText : p.textPrimary)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(active ? p.accent : p.bgCard)
                            .clipShape(Capsule())
                            .overlay(Capsule().stroke(active ? Color.clear : p.borderSubtle, lineWidth: 1))
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
        }
    }

    private func workerDisplaySnapshot(base: ContextWindowSnapshot, worker w: ContextWorkerSnapshot) -> ContextWindowSnapshot {
        var copy = base
        copy.usedTokens = w.usedTokens
        copy.contextWindowTokens = w.contextWindowTokens
        copy.remainingTokens = w.remainingTokens
        copy.usagePercent = w.usagePercent
        copy.health = w.health
        copy.source = w.source
        copy.inFlight = w.inFlight
        copy.model = w.model.isEmpty ? base.model : w.model
        copy.promptCache = ContextPromptCacheInfo(
            supported: w.cacheReadTokens > 0 || w.cacheHitRatio > 0,
            hitRatePercent: w.cacheHitRatio * 100.0,
            cacheReadTokens: w.cacheReadTokens,
            cacheWriteTokens: 0,
            uncachedInputTokens: 0
        )
        if let wb = w.breakdown {
            copy.breakdown = wb
        }
        if base.selectedWorkerId == w.subagentId, let wi = base.workerItems {
            copy.items = wi
        } else {
            copy.items = []
        }
        return copy
    }

    @ViewBuilder
    private func legacySlimCard(bloat: ContextLegacyToolBloat, palette p: RokBotPalette) -> some View {
        HStack(alignment: .center, spacing: 12) {
            VStack(alignment: .leading, spacing: 4) {
                Text(L10n.t("旧工具上下文瘦身", "Slim Tool History"))
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
                Text(L10n.t(
                    "历史工具记录 \(bloat.toolEntries) 条（占比 \(Int(bloat.toolSharePercent.rounded()))%）· 仅归档模型上下文，保留聊天记录",
                    "\(bloat.toolEntries) tool entries (\(Int(bloat.toolSharePercent.rounded()))% share) · keeps visual chat intact"
                ))
                .font(.system(size: 12))
                .foregroundStyle(p.textMuted)
            }
            Spacer(minLength: 8)
            Button {
                Task { await executeSlimContext() }
            } label: {
                Text(isSlimming ? L10n.t("瘦身中…", "Slimming…") : L10n.t("瘦身旧上下文", "Slim"))
                    .font(.system(size: 12.5, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
                    .padding(.horizontal, 12)
                    .padding(.vertical, 7)
                    .background(p.bgSurface2)
                    .clipShape(Capsule())
                    .overlay(Capsule().stroke(p.border, lineWidth: 1))
            }
            .buttonStyle(.plain)
            .disabled(isSlimming)
        }
        .padding(14)
        .background(p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous).stroke(p.borderSubtle, lineWidth: 1))
    }

    @ViewBuilder
    private func workerContextsCard(workers: [ContextWorkerSnapshot], palette p: RokBotPalette) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text(L10n.t("工作子线程上下文", "Worker Contexts"))
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
                Spacer()
                Text("\(workers.count)")
                    .font(.system(size: 12, weight: .semibold).monospacedDigit())
                    .foregroundStyle(p.textMuted)
            }
            ForEach(workers) { w in
                let isBusy = busyWorkerId == w.subagentId
                let cachePct = Int((w.cacheHitRatio * 100.0).rounded())
                let canCompact = w.status != "running" && w.status != "archived"
                let ratio = w.contextWindowTokens > 0 ? min(1.0, max(0.0, Double(w.usedTokens) / Double(w.contextWindowTokens))) : 0
                VStack(alignment: .leading, spacing: 6) {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(w.status == "running" ? p.success : (w.status == "error" ? p.danger : p.textMuted.opacity(0.6)))
                            .frame(width: 7, height: 7)
                        Text(w.promptPreview.isEmpty ? w.subagentType : w.promptPreview)
                            .font(.system(size: 12.5, weight: .medium))
                            .foregroundStyle(p.textPrimary)
                            .lineLimit(1)
                        if w.isSticky {
                            badgePill("Sticky", color: p.accent)
                        }
                        Spacer(minLength: 4)
                        Button {
                            Task { await executeCompactWorker(w.subagentId) }
                        } label: {
                            Text(L10n.t("压缩", "Compact"))
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundStyle(p.textPrimary)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(p.bgCard)
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(!canCompact || isBusy)
                        .opacity(!canCompact || isBusy ? 0.45 : 1)

                        Button {
                            Task { await executeResetWorker(w.subagentId) }
                        } label: {
                            Text(L10n.t("重置", "Reset"))
                                .font(.system(size: 11, weight: .medium))
                                .foregroundStyle(p.textSecondary)
                                .padding(.horizontal, 8)
                                .padding(.vertical, 4)
                                .background(p.bgCard)
                                .clipShape(Capsule())
                        }
                        .buttonStyle(.plain)
                        .disabled(isBusy)
                        .opacity(isBusy ? 0.45 : 1)
                    }
                    HStack {
                        let utSuffix: String = {
                            guard let ut = w.usageTotals else { return "" }
                            let cost = ut.costUsd.map { String(format: " ($%.4f)", $0) } ?? ""
                            return " · \(ContextWindowFormatting.formatTokens(ut.total))\(cost)"
                        }()
                        Text("\(w.model.isEmpty ? w.subagentType : w.model) · \(L10n.t("\(w.stepsCompleted) 步", "\(w.stepsCompleted) steps"))\(cachePct > 0 ? " · cache \(cachePct)%" : "")\(utSuffix)")
                            .lineLimit(1)
                        Spacer()
                        Text("\(ContextWindowFormatting.formatTokens(w.usedTokens)) / \(ContextWindowFormatting.formatTokens(w.contextWindowTokens)) (\(Int(w.usagePercent.rounded()))%)")
                            .monospacedDigit()
                    }
                    .font(.system(size: 11))
                    .foregroundStyle(p.textMuted)
                    GeometryReader { geo in
                        ZStack(alignment: .leading) {
                            Capsule().fill(p.bgCard)
                            Capsule()
                                .fill(w.usagePercent >= 90 ? p.danger : (w.usagePercent >= 75 ? p.warning : p.success))
                                .frame(width: max(w.usedTokens > 0 ? 4 : 0, geo.size.width * ratio))
                        }
                    }
                    .frame(height: 4)
                }
                .padding(10)
                .background(p.bgSurface2.opacity(0.65))
                .clipShape(RoundedRectangle(cornerRadius: 10, style: .continuous))
            }
        }
        .padding(14)
        .background(p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous).stroke(p.borderSubtle, lineWidth: 1))
    }

    private func executeSlimContext() async {
        guard !isSlimming else { return }
        isSlimming = true
        defer { isSlimming = false }
        do {
            let res = try await session.http.slimContext(agentId: agentId)
            let slimmed = res["slimmed"]?.bool ?? false
            RokBotHaptics.confirm()
            session.showToast(slimmed ? L10n.t("旧工具上下文已瘦身归档", "Tool history slimmed") : L10n.t("当前上下文已足够精简", "Context is already slim"))
            if let snapJson = res["snapshot"], snapJson.object != nil {
                snapshot = ContextWindowParser.parse(snapJson)
            } else {
                await reload()
            }
        } catch {
            RokBotHaptics.reject()
            session.showToast(L10n.t("瘦身失败: \(error.localizedDescription)", "Slim failed: \(error.localizedDescription)"))
        }
    }

    private func executeCompactWorker(_ subagentId: String) async {
        guard busyWorkerId == nil else { return }
        busyWorkerId = subagentId
        defer { busyWorkerId = nil }
        do {
            let res = try await session.http.compactWorkerContext(agentId: agentId, subagentId: subagentId)
            let compacted = res["compacted"]?.bool ?? false
            RokBotHaptics.confirm()
            session.showToast(compacted ? L10n.t("子线程上下文已压缩", "Worker context compacted") : L10n.t("子线程消息较短，无需压缩", "Worker history too short"))
            if let snapJson = res["snapshot"], snapJson.object != nil {
                snapshot = ContextWindowParser.parse(snapJson)
            } else {
                await reload()
            }
        } catch {
            RokBotHaptics.reject()
            session.showToast(L10n.t("子线程压缩失败: \(error.localizedDescription)", "Worker compact failed: \(error.localizedDescription)"))
        }
    }

    private func executeResetWorker(_ subagentId: String) async {
        guard busyWorkerId == nil else { return }
        busyWorkerId = subagentId
        defer { busyWorkerId = nil }
        do {
            let res = try await session.http.resetWorkerContext(agentId: agentId, subagentId: subagentId)
            RokBotHaptics.confirm()
            session.showToast(L10n.t("子线程上下文已重置", "Worker context reset"))
            if let snapJson = res["snapshot"], snapJson.object != nil {
                snapshot = ContextWindowParser.parse(snapJson)
            } else {
                await reload()
            }
        } catch {
            RokBotHaptics.reject()
            session.showToast(L10n.t("重置失败: \(error.localizedDescription)", "Reset failed: \(error.localizedDescription)"))
        }
    }
}
