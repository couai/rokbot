import Charts
import RokBotCore
import SwiftUI

// MARK: - Full-Parity Usage Report V2 Screen (Android UsageActivity.java parity)
// Default period: "today". Supports 5 tabs incl. custom date range, scope switch,
// dimension filter chips, 8 KPI cards w/ long-press exact values, token composition bar,
// stacked trend chart, donut ring + sortable tappable breakdown, paginated request log, and CSV export.

struct UsageReportView: View {
    let session: AppSessionViewModel
    var initialAgentId: String? = nil
    let onDismiss: () -> Void

    @Environment(\.colorScheme) private var scheme

    @State private var range = "today"
    @State private var customFrom: String = UsageReportView.todayString()
    @State private var customTo: String = UsageReportView.todayString()
    @State private var showCustomRangeSheet = false
    @State private var scopeMode = "self"
    @State private var filters: [String: String] = [:]
    @State private var chartMode = "model" // "model" | "type" | "requests"
    @State private var breakdownDim = "model"
    @State private var sortBy = "total"
    @State private var sortDesc = true
    @State private var offset = 0

    @State private var report: UsageReportV2?
    @State private var isLoading = true
    @State private var isExporting = false
    @State private var errorMessage: String?
    @State private var selectedBucketLabel: String?
    @State private var showFilterSheet = false
    @State private var exactKpiKeys: Set<String> = []
    @State private var shareFileURL: URL?
    @State private var showShareSheet = false

    private var isZh: Bool { L10n.isChinese }

    private var isMember: Bool {
        (session.hostProfile?.user?.role ?? "").lowercased() == "member"
    }

    private var paletteColors: [Color] {
        scheme == .dark
            ? [Color(rokHex: "#4DA3FF"), Color(rokHex: "#4CD964"), Color(rokHex: "#FFB340"), Color(rokHex: "#C77DFF"), Color(rokHex: "#FF6961"), Color(rokHex: "#64D2FF"), Color(rokHex: "#9E9E9E")]
            : [Color(rokHex: "#0A84FF"), Color(rokHex: "#34C759"), Color(rokHex: "#FF9500"), Color(rokHex: "#AF52DE"), Color(rokHex: "#FF3B30"), Color(rokHex: "#5AC8FA"), Color(rokHex: "#8E8E93")]
    }

    private static func todayString() -> String {
        let f = DateFormatter()
        f.dateFormat = "yyyy-MM-dd"
        f.locale = Locale(identifier: "en_US_POSIX")
        return f.string(from: Date())
    }

    var body: some View {
        let _ = session.language
        let p = RokBotPalette.forScheme(scheme)

        VStack(spacing: 0) {
            // Pinned Header (title bar + 5 range tabs stay pinned while scrolling)
            VStack(spacing: 10) {
                HStack(spacing: 10) {
                    CircleIconButton(systemName: "chevron.left", accessibilityLabel: L10n.t("返回", "Back")) {
                        onDismiss()
                    }
                    Text(L10n.t("用量", "Usage"))
                        .font(.system(size: 19, weight: .bold))
                        .foregroundStyle(p.textPrimary)
                    Spacer()
                    CircleIconButton(systemName: "arrow.clockwise", accessibilityLabel: L10n.t("刷新", "Refresh")) {
                        Task { await fetchReport(resetOffset: false) }
                    }
                    .disabled(isLoading)
                    CircleIconButton(systemName: "arrow.down.to.line", accessibilityLabel: L10n.t("导出 CSV", "Export CSV")) {
                        Task { await exportCSV() }
                    }
                    .disabled(isExporting || report == nil)
                }

                // 5 Period Tabs: Today / 7d / 30d / All / Custom
                HStack(spacing: 2) {
                    ForEach([
                        ("today", L10n.t("今天", "Today")),
                        ("7d", L10n.t("7 天", "7 days")),
                        ("30d", L10n.t("30 天", "30 days")),
                        ("all", L10n.t("全部", "All")),
                        ("custom", L10n.t("自定义", "Custom")),
                    ], id: \.0) { key, label in
                        let active = range == key
                        Button {
                            RokBotHaptics.tick()
                            if key == "custom" {
                                showCustomRangeSheet = true
                            } else if range != key {
                                range = key
                                selectedBucketLabel = nil
                                Task { await fetchReport(resetOffset: true) }
                            }
                        } label: {
                            Text(label)
                                .font(.system(size: 12.5, weight: active ? .semibold : .medium))
                                .foregroundStyle(active ? p.textPrimary : p.textSecondary)
                                .lineLimit(1)
                                .minimumScaleFactor(0.8)
                                .frame(maxWidth: .infinity)
                                .frame(height: 30)
                                .background(active ? p.bgCard : Color.clear)
                                .clipShape(Capsule())
                                .shadow(color: active ? p.shadowAmbient.opacity(0.4) : .clear, radius: 2, y: 1)
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(3)
                .background(p.bgSurface2)
                .clipShape(Capsule())
            }
            .padding(.horizontal, 16)
            .padding(.top, 8)
            .padding(.bottom, 10)
            .background(p.bgPaper)

            Rectangle().fill(p.borderSubtle).frame(height: 0.6)

            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    if !isMember && (report?.canViewAllUsers == true) {
                        RokBotSegmentedTabs(
                            options: [
                                RokBotSegmentedTabOption(value: "self", label: L10n.t("我的用量", "My usage")),
                                RokBotSegmentedTabOption(value: "all", label: L10n.t("全部用户", "All users")),
                            ],
                            selection: $scopeMode,
                            accentColor: p.textPrimary,
                            isCompact: true
                        )
                        .onChange(of: scopeMode) { _, _ in
                            filters.removeValue(forKey: "user")
                            Task { await fetchReport(resetOffset: true) }
                        }
                    }

                    if let r = report {
                        let line = UsageFormatting.rangeLine(report: r, isZh: isZh)
                        if !line.isEmpty {
                            Text(line)
                                .font(.system(size: 12))
                                .foregroundStyle(p.textMuted)
                                .padding(.horizontal, 2)
                        }
                    }

                    // Filter chips bar
                    filterBar(palette: p)

                    if isLoading && report == nil {
                        HStack {
                            Spacer()
                            ProgressView().tint(p.textPrimary)
                            Spacer()
                        }
                        .padding(.vertical, 56)
                    } else if let errorMessage, report == nil {
                        VStack(alignment: .leading, spacing: 10) {
                            Text(errorMessage)
                                .font(.system(size: 13))
                                .foregroundStyle(p.danger)
                            Button {
                                Task { await fetchReport(resetOffset: false) }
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
                        .background(p.danger.opacity(0.1))
                        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
                    } else if let r = report {
                        if r.isEmpty {
                            emptyCard(palette: p)
                        } else {
                            kpiGrid(report: r, palette: p)
                            if !r.roleBreakdown.isEmpty {
                                roleBreakdownCard(report: r, palette: p)
                            }
                            compositionCard(report: r, palette: p)
                            trendCard(report: r, palette: p)
                            breakdownCard(report: r, palette: p)
                            if !r.items.isEmpty || r.requestTotal > 0 {
                                requestsCard(report: r, palette: p)
                            }
                        }
                    }
                }
                .padding(.horizontal, 16)
                .padding(.top, 10)
                .padding(.bottom, 32)
            }
            .background(p.bgPaper)
        }
        .background(p.bgPaper.ignoresSafeArea())
        .sheet(isPresented: $showCustomRangeSheet) {
            customRangeSheet(palette: p)
        }
        .sheet(isPresented: $showFilterSheet) {
            if let r = report {
                filterSheet(report: r, palette: p)
            }
        }
        .sheet(isPresented: $showShareSheet) {
            if let shareFileURL {
                UsageShareSheet(url: shareFileURL)
            }
        }
        .task {
            if let aid = initialAgentId, !aid.isEmpty {
                filters["agent"] = aid
            }
            await fetchReport(resetOffset: true)
        }
    }

    // MARK: - Filter Bar

    private func filterBar(palette p: RokBotPalette) -> some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: 8) {
                Button {
                    RokBotHaptics.tick()
                    showFilterSheet = true
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "line.3.horizontal.decrease.circle")
                            .font(.system(size: 13.5))
                        Text(L10n.t("筛选", "Filter"))
                            .font(.system(size: 12.5, weight: .semibold))
                    }
                    .foregroundStyle(p.textPrimary)
                    .padding(.horizontal, 11)
                    .padding(.vertical, 6)
                    .background(p.bgCard)
                    .clipShape(Capsule())
                    .overlay(Capsule().stroke(p.border, lineWidth: 0.8))
                }
                .buttonStyle(.plain)

                ForEach(UsageReportV2.filterKeys.compactMap { k in filters[k].map { (k, $0) } }, id: \.0) { key, val in
                    let valText: String = {
                        if let opt = report?.options[key]?.first(where: { $0.key == val }), let lbl = opt.label {
                            return lbl
                        }
                        if key == "kind" { return UsageFormatting.sceneLabel(val, isZh: isZh) }
                        if key == "status" { return UsageFormatting.statusLabel(val, isZh: isZh) }
                        if val == UsageReportV2.noneKey { return L10n.t("未记录", "Unrecorded") }
                        return val
                    }()
                    Button {
                        RokBotHaptics.tick()
                        filters.removeValue(forKey: key)
                        Task { await fetchReport(resetOffset: true) }
                    } label: {
                        HStack(spacing: 4) {
                            Text("\(UsageFormatting.dimensionLabel(key, isZh: isZh))：\(valText)")
                                .lineLimit(1)
                            Image(systemName: "xmark")
                                .font(.system(size: 10, weight: .bold))
                        }
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(p.accentText)
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .background(p.accent)
                        .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }

                if !filters.isEmpty {
                    Button {
                        RokBotHaptics.tick()
                        filters.removeAll()
                        Task { await fetchReport(resetOffset: true) }
                    } label: {
                        Text(L10n.t("全部清除", "Clear all"))
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(p.textSecondary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 6)
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    // MARK: - Empty Card

    private func emptyCard(palette p: RokBotPalette) -> some View {
        RokBotCardGroup {
            VStack(spacing: 12) {
                Image(systemName: "chart.bar")
                    .font(.system(size: 32))
                    .foregroundStyle(p.textMuted)
                Text(L10n.t("这段时间还没有模型请求", "No model requests in this range"))
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(p.textPrimary)
                if !filters.isEmpty {
                    Button {
                        RokBotHaptics.tick()
                        filters.removeAll()
                        Task { await fetchReport(resetOffset: true) }
                    } label: {
                        Text(L10n.t("清除筛选", "Clear filters"))
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(p.accentText)
                            .padding(.horizontal, 16)
                            .padding(.vertical, 8)
                            .background(p.accent)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(28)
            .frame(maxWidth: .infinity)
        }
    }

    // MARK: - 8-KPI Summary Grid (2 columns, long-press toggles exact grouped value)

    private func kpiGrid(report r: UsageReportV2, palette p: RokBotPalette) -> some View {
        let t = r.totals
        let ch = r.changes
        let cols = [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)]

        return LazyVGrid(columns: cols, spacing: 8) {
            kpiCard(
                key: "cost",
                title: L10n.t("总花费", "Total cost"),
                value: r.priced ? UsageFormatting.formatCost(t.cost, currency: r.currency) : "—",
                sub: r.priced ? "\(t.costRecorded)/\(t.requests) \(L10n.t("已计费", "priced"))" : L10n.t("未配置单价", "Unpriced"),
                delta: ch?["cost"] ?? nil,
                lowerIsBetter: true,
                palette: p
            )
            kpiCard(
                key: "tokens",
                title: L10n.t("总 Token", "Total tokens"),
                value: exactKpiKeys.contains("tokens") ? UsageFormatting.formatExactGrouped(t.total) : UsageFormatting.formatCount(t.total, isZh: isZh),
                sub: "\(L10n.t("入", "In")) \(UsageFormatting.formatCount(t.input, isZh: isZh)) / \(L10n.t("出", "Out")) \(UsageFormatting.formatCount(t.output, isZh: isZh))",
                delta: ch?["total"] ?? nil,
                lowerIsBetter: true,
                palette: p
            )
            kpiCard(
                key: "requests",
                title: L10n.t("请求次数", "Requests"),
                value: exactKpiKeys.contains("requests") ? UsageFormatting.formatExactGrouped(t.requests) : UsageFormatting.formatCount(t.requests, isZh: isZh),
                sub: "\(L10n.t("失败", "Failed")) \(t.failed) · \(L10n.t("取消", "Cancelled")) \(t.cancelled)",
                delta: ch?["requests"] ?? nil,
                lowerIsBetter: false,
                palette: p
            )
            kpiCard(
                key: "duration",
                title: L10n.t("平均耗时", "Avg duration"),
                value: UsageFormatting.formatDurationMs(t.avgDurationMs),
                sub: "P50 \(UsageFormatting.formatDurationMs(t.p50DurationMs)) · P95 \(UsageFormatting.formatDurationMs(t.p95DurationMs))",
                delta: ch?["avgDurationMs"] ?? nil,
                lowerIsBetter: true,
                palette: p
            )
            kpiCard(
                key: "speed",
                title: L10n.t("输出速度", "Output speed"),
                value: UsageFormatting.formatRate(t.outputTokensPerSec),
                sub: "\(L10n.t("总速", "Total")) \(UsageFormatting.formatRate(t.totalTokensPerSec))",
                delta: ch?["outputTokensPerSec"] ?? nil,
                lowerIsBetter: false,
                palette: p
            )
            kpiCard(
                key: "ttft",
                title: L10n.t("首次延迟 (TTFT)", "Avg TTFT"),
                value: UsageFormatting.formatDurationMs(t.avgTtftMs),
                sub: "P50 \(UsageFormatting.formatDurationMs(t.p50TtftMs))",
                delta: ch?["avgTtftMs"] ?? nil,
                lowerIsBetter: true,
                palette: p
            )
            kpiCard(
                key: "failRate",
                title: L10n.t("失败率", "Failure rate"),
                value: UsageFormatting.formatPercent(t.failureRate),
                sub: "\(L10n.t("已记录", "Recorded")) \(t.statusRecorded)",
                delta: ch?["failureRate"] ?? nil,
                lowerIsBetter: true,
                palette: p
            )
            kpiCard(
                key: "cacheHit",
                title: L10n.t("缓存命中率", "Cache hit rate"),
                value: UsageFormatting.formatPercent(t.cacheHitRate),
                sub: "\(L10n.t("命中", "Hit")) \(UsageFormatting.formatCount(t.cached, isZh: isZh))",
                delta: ch?["cacheHitRate"] ?? nil,
                lowerIsBetter: false,
                palette: p
            )
        }
    }

    private func kpiCard(
        key: String,
        title: String,
        value: String,
        sub: String,
        delta: Double?,
        lowerIsBetter: Bool,
        palette p: RokBotPalette
    ) -> some View {
        let deltaText = UsageFormatting.formatChangePct(delta)
        let deltaColor: Color = {
            guard let delta, abs(delta) >= 0.005 else { return p.textMuted }
            let good = lowerIsBetter ? (delta < 0) : (delta > 0)
            return good ? p.success : p.danger
        }()

        return VStack(alignment: .leading, spacing: 4) {
            HStack(spacing: 4) {
                Text(title)
                    .font(.system(size: 11.5, weight: .medium))
                    .foregroundStyle(p.textMuted)
                    .lineLimit(1)
                Spacer(minLength: 2)
                if let deltaText {
                    Text(deltaText)
                        .font(.system(size: 10.5, weight: .bold))
                        .monospacedDigit()
                        .foregroundStyle(deltaColor)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1.5)
                        .background(deltaColor.opacity(0.12))
                        .clipShape(Capsule())
                }
            }
            Text(value)
                .font(.system(size: 18, weight: .bold))
                .monospacedDigit()
                .foregroundStyle(p.textPrimary)
                .lineLimit(1)
                .minimumScaleFactor(0.75)
            Text(sub)
                .font(.system(size: 10.5))
                .foregroundStyle(p.textSecondary)
                .lineLimit(1)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(p.bgCard)
        .clipShape(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous))
        .overlay(RoundedRectangle(cornerRadius: RokBotRadius.card, style: .continuous).stroke(p.borderSubtle, lineWidth: 0.8))
        .onLongPressGesture(minimumDuration: 0.35) {
            RokBotHaptics.tick()
            if exactKpiKeys.contains(key) {
                exactKpiKeys.remove(key)
            } else {
                exactKpiKeys.insert(key)
            }
        }
    }

    // MARK: - Token Composition Bar

    private func compositionCard(report r: UsageReportV2, palette p: RokBotPalette) -> some View {
        let t = r.totals
        let uncachedIn = max(Int64(0), t.input - t.cached)
        let denom = max(Int64(1), uncachedIn + t.cached + t.output + t.reasoning)
        let segments: [(String, Int64, Color)] = [
            (L10n.t("未命中输入", "Uncached in"), uncachedIn, Color(rokHex: "#0A84FF")),
            (L10n.t("缓存命中", "Cache hit"), t.cached, Color(rokHex: "#34C759")),
            (L10n.t("输出", "Output"), t.output, Color(rokHex: "#FF9500")),
            (L10n.t("推理", "Reasoning"), t.reasoning, Color(rokHex: "#AF52DE")),
        ]

        return RokBotCardGroup {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(L10n.t("Token 构成", "Token composition"))
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(p.textPrimary)
                    Spacer()
                    Text("\(UsageFormatting.formatCount(t.total, isZh: isZh)) tok")
                        .font(.system(size: 12))
                        .monospacedDigit()
                        .foregroundStyle(p.textMuted)
                }

                GeometryReader { geo in
                    HStack(spacing: 1.5) {
                        ForEach(segments.filter { $0.1 > 0 }, id: \.0) { seg in
                            Rectangle()
                                .fill(seg.2)
                                .frame(width: max(2, geo.size.width * (Double(seg.1) / Double(denom))))
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(p.bgSurface2)
                    .clipShape(Capsule())
                }
                .frame(height: 10)

                LazyVGrid(columns: [GridItem(.flexible()), GridItem(.flexible())], spacing: 6) {
                    ForEach(segments, id: \.0) { label, val, col in
                        HStack(spacing: 6) {
                            Circle().fill(col).frame(width: 8, height: 8)
                            Text(label)
                                .font(.system(size: 11.5))
                                .foregroundStyle(p.textSecondary)
                            Spacer()
                            Text("\(UsageFormatting.formatCount(val, isZh: isZh)) \(Int((Double(val) / Double(denom) * 100).rounded()))%")
                                .font(.system(size: 11, weight: .semibold))
                                .monospacedDigit()
                                .foregroundStyle(p.textPrimary)
                        }
                    }
                }
            }
            .padding(16)
        }
    }

    // MARK: - Stacked Trend Chart

    private struct StackedBarDatum: Identifiable {
        let id: String
        let bucketLabel: String
        let seriesLabel: String
        let value: Double
    }

    private func trendCard(report r: UsageReportV2, palette p: RokBotPalette) -> some View {
        let unitLabel: String = {
            switch r.unit {
            case "hour": return L10n.t("每小时", "Hourly")
            case "month": return L10n.t("每月", "Monthly")
            default: return L10n.t("每天", "Daily")
            }
        }()

        let topModels = r.series.isEmpty ? Array(r.rows(for: "model").prefix(7).map(\.key)) : r.series
        let otherLabel = L10n.t("其他", "Other")
        let chartData: [StackedBarDatum] = r.buckets.flatMap { b -> [StackedBarDatum] in
            let lbl = UsageFormatting.bucketShortLabel(b.start, unit: r.unit)
            switch chartMode {
            case "type":
                let uncached = max(Int64(0), b.totals.input - b.totals.cached)
                return [
                    StackedBarDatum(id: "\(lbl)-cr", bucketLabel: lbl, seriesLabel: L10n.t("缓存读取", "Cache read"), value: Double(b.totals.cached)),
                    StackedBarDatum(id: "\(lbl)-in", bucketLabel: lbl, seriesLabel: L10n.t("未命中输入", "Uncached in"), value: Double(uncached)),
                    StackedBarDatum(id: "\(lbl)-out", bucketLabel: lbl, seriesLabel: L10n.t("输出", "Output"), value: Double(b.totals.output)),
                ]
            case "requests":
                let ok = max(Int64(0), b.totals.requests - b.totals.failed)
                return [
                    StackedBarDatum(id: "\(lbl)-ok", bucketLabel: lbl, seriesLabel: L10n.t("成功", "OK"), value: Double(ok)),
                    StackedBarDatum(id: "\(lbl)-fail", bucketLabel: lbl, seriesLabel: L10n.t("失败", "Failed"), value: Double(b.totals.failed)),
                ]
            default:
                if b.models.isEmpty {
                    return [StackedBarDatum(id: "\(lbl)-all", bucketLabel: lbl, seriesLabel: L10n.t("全部模型", "All models"), value: Double(b.totals.total))]
                }
                var out: [StackedBarDatum] = []
                var other: Int64 = 0
                for m in b.models {
                    if topModels.contains(m.model) {
                        out.append(StackedBarDatum(id: "\(lbl)-\(m.model)", bucketLabel: lbl, seriesLabel: m.model, value: Double(m.total)))
                    } else {
                        other += m.total
                    }
                }
                if other > 0 {
                    out.append(StackedBarDatum(id: "\(lbl)-other", bucketLabel: lbl, seriesLabel: otherLabel, value: Double(other)))
                }
                return out
            }
        }

        return RokBotCardGroup {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text("\(L10n.t("趋势", "Trend")) · \(unitLabel)")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(p.textPrimary)
                    Spacer()
                    RokBotSegmentedTabs(
                        options: [
                            RokBotSegmentedTabOption(value: "model", label: L10n.t("按模型", "Model")),
                            RokBotSegmentedTabOption(value: "type", label: L10n.t("按类型", "Type")),
                            RokBotSegmentedTabOption(value: "requests", label: L10n.t("请求", "Req")),
                        ],
                        selection: $chartMode,
                        accentColor: p.textPrimary,
                        isCompact: true
                    )
                    .frame(width: 170)
                }

                if let sel = selectedBucketLabel,
                   let bucket = r.buckets.first(where: { UsageFormatting.bucketShortLabel($0.start, unit: r.unit) == sel }) {
                    Text("\(sel) · \(chartMode == "requests" ? "\(bucket.totals.requests) req" : "\(UsageFormatting.formatCount(bucket.totals.total, isZh: isZh)) tok")")
                        .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
                        .foregroundStyle(p.textPrimary)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(p.bgSurface2)
                        .clipShape(Capsule())
                }

                if r.buckets.isEmpty {
                    Text(L10n.t("暂无趋势数据", "No trend data"))
                        .font(.caption)
                        .foregroundStyle(p.textMuted)
                        .frame(height: 150)
                        .frame(maxWidth: .infinity)
                } else {
                    Chart(chartData) { datum in
                        BarMark(
                            x: .value("Bucket", datum.bucketLabel),
                            y: .value("Value", datum.value)
                        )
                        .foregroundStyle(by: .value("Series", datum.seriesLabel))
                        .cornerRadius(2)
                    }
                    .chartForegroundStyleScale(range: paletteColors)
                    .chartLegend(position: .bottom, alignment: .leading, spacing: 8)
                    .chartXSelection(value: $selectedBucketLabel)
                    .frame(height: 210)
                }
            }
            .padding(16)
        }
    }

    // MARK: - Breakdown Donut + Sort Chips + Tappable Filter Rows

    private func breakdownCard(report r: UsageReportV2, palette p: RokBotPalette) -> some View {
        var dims = ["model", "provider", "profile", "kind", "agent"]
        if r.showUserDimension { dims.append("user") }
        let rawRows = r.rows(for: breakdownDim)
        let sortedRows = rawRows.sorted { a, b in
            let va: Double
            let vb: Double
            switch sortBy {
            case "requests": va = Double(a.totals.requests); vb = Double(b.totals.requests)
            case "duration": va = a.totals.avgDurationMs ?? 0; vb = b.totals.avgDurationMs ?? 0
            case "speed": va = a.totals.outputTokensPerSec ?? 0; vb = b.totals.outputTokensPerSec ?? 0
            case "ttft": va = a.totals.avgTtftMs ?? 0; vb = b.totals.avgTtftMs ?? 0
            case "fail": va = a.totals.failureRate ?? 0; vb = b.totals.failureRate ?? 0
            case "cost": va = a.totals.cost ?? 0; vb = b.totals.cost ?? 0
            default: va = Double(a.totals.total); vb = Double(b.totals.total)
            }
            return sortDesc ? (va > vb) : (va < vb)
        }

        return RokBotCardGroup {
            VStack(alignment: .leading, spacing: 10) {
                Text(L10n.t("维度拆分", "Breakdown"))
                    .font(.system(size: 14, weight: .bold))
                    .foregroundStyle(p.textPrimary)

                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(dims, id: \.self) { dim in
                            let active = breakdownDim == dim
                            Button {
                                RokBotHaptics.tick()
                                breakdownDim = dim
                            } label: {
                                Text(UsageFormatting.dimensionLabel(dim, isZh: isZh))
                                    .font(.system(size: 12.5, weight: active ? .semibold : .medium))
                                    .foregroundStyle(active ? p.accentText : p.textSecondary)
                                    .padding(.horizontal, 12)
                                    .padding(.vertical, 6)
                                    .background(active ? p.accent : p.bgSurface2)
                                    .clipShape(Capsule())
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                // Donut ring + top-4 legend
                if !sortedRows.isEmpty {
                    HStack(spacing: 14) {
                        donutChart(rows: Array(sortedRows.prefix(6)), palette: p)
                            .frame(width: 112, height: 112)
                        VStack(alignment: .leading, spacing: 6) {
                            ForEach(Array(sortedRows.prefix(4).enumerated()), id: \.element.id) { idx, row in
                                HStack(spacing: 6) {
                                    Circle().fill(paletteColors[idx % paletteColors.count]).frame(width: 8, height: 8)
                                    Text(displayRowLabel(row, dim: breakdownDim))
                                        .font(.system(size: 12))
                                        .foregroundStyle(p.textPrimary)
                                        .lineLimit(1)
                                    Spacer()
                                    Text("\(Int((row.share * 100).rounded()))%")
                                        .font(.system(size: 11.5, weight: .semibold))
                                        .monospacedDigit()
                                        .foregroundStyle(p.textSecondary)
                                }
                            }
                        }
                    }
                    .padding(.vertical, 4)
                }

                // Sort chips
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach([
                            ("total", "Token"),
                            ("requests", L10n.t("请求", "Req")),
                            ("duration", L10n.t("耗时", "Time")),
                            ("speed", L10n.t("速度", "Speed")),
                            ("ttft", L10n.t("首字", "TTFT")),
                            ("fail", L10n.t("失败", "Fail")),
                            ("cost", L10n.t("花费", "Cost")),
                        ], id: \.0) { k, lbl in
                            let active = sortBy == k
                            Button {
                                RokBotHaptics.tick()
                                if sortBy == k { sortDesc.toggle() } else { sortBy = k; sortDesc = true }
                            } label: {
                                Text(active ? "\(lbl) \(sortDesc ? "↓" : "↑")" : lbl)
                                    .font(.system(size: 11.5, weight: active ? .semibold : .regular))
                                    .foregroundStyle(active ? p.textPrimary : p.textSecondary)
                                    .padding(.horizontal, 9)
                                    .padding(.vertical, 4)
                                    .background(active ? p.bgSurface2 : Color.clear)
                                    .clipShape(Capsule())
                                    .overlay(Capsule().stroke(p.borderSubtle, lineWidth: 0.75))
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }

                // Rows (tap filters by dimension value!)
                let maxTok = max(Int64(1), sortedRows.map(\.totals.total).max() ?? 1)
                ForEach(Array(sortedRows.enumerated()), id: \.element.id) { idx, row in
                    let col = paletteColors[idx % paletteColors.count]
                    Button {
                        RokBotHaptics.tick()
                        filters[breakdownDim] = row.key
                        Task { await fetchReport(resetOffset: true) }
                    } label: {
                        VStack(alignment: .leading, spacing: 5) {
                            HStack(spacing: 6) {
                                Circle().fill(col).frame(width: 8, height: 8)
                                Text(displayRowLabel(row, dim: breakdownDim))
                                    .font(.system(size: 13.5, weight: .medium))
                                    .foregroundStyle(p.textPrimary)
                                    .lineLimit(1)
                                Spacer()
                                Text("\(UsageFormatting.formatCount(row.totals.total, isZh: isZh)) tok")
                                    .font(.system(size: 12.5, weight: .semibold))
                                    .monospacedDigit()
                                    .foregroundStyle(p.textPrimary)
                            }
                            GeometryReader { geo in
                                ZStack(alignment: .leading) {
                                    Capsule().fill(p.bgSurface2).frame(height: 5)
                                    Capsule().fill(col)
                                        .frame(width: max(4, geo.size.width * min(1.0, Double(row.totals.total) / Double(maxTok))), height: 5)
                                }
                            }
                            .frame(height: 5)
                            Text("\(row.totals.requests) \(L10n.t("次", "req")) · \(UsageFormatting.formatDurationMs(row.totals.avgDurationMs)) · \(UsageFormatting.formatCost(row.totals.cost, currency: r.currency))")
                                .font(.system(size: 11))
                                .foregroundStyle(p.textMuted)
                        }
                        .padding(.vertical, 5)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(16)
        }
    }

    private func donutChart(rows: [UsageDimensionRowV2], palette p: RokBotPalette) -> some View {
        let total = max(0.0001, rows.map(\.share).reduce(0, +))
        let colors = paletteColors
        return Canvas { ctx, size in
            let rect = CGRect(origin: .zero, size: size).insetBy(dx: 10, dy: 10)
            let center = CGPoint(x: rect.midX, y: rect.midY)
            let radius = min(rect.width, rect.height) / 2
            var startAngle = Angle.degrees(-90)
            for (idx, row) in rows.enumerated() {
                let sweep = max(0, (row.share / total) * 360.0)
                let endAngle = startAngle + .degrees(sweep)
                var path = Path()
                path.addArc(center: center, radius: radius, startAngle: startAngle, endAngle: endAngle, clockwise: false)
                ctx.stroke(path, with: .color(colors[idx % colors.count]), style: StrokeStyle(lineWidth: 16, lineCap: .butt))
                startAngle = endAngle
            }
        }
    }

    // MARK: - Paginated Request Log

    private func requestsCard(report r: UsageReportV2, palette p: RokBotPalette) -> some View {
        let startIdx = r.offset + (r.items.isEmpty ? 0 : 1)
        let endIdx = r.offset + r.items.count
        let canPrev = r.offset > 0
        let canNext = Int64(r.offset + r.items.count) < r.requestTotal

        return RokBotCardGroup {
            VStack(alignment: .leading, spacing: 10) {
                HStack {
                    Text(L10n.t("请求明细", "Requests"))
                        .font(.system(size: 14, weight: .bold))
                        .foregroundStyle(p.textPrimary)
                    Spacer()
                    Text("\(startIdx)–\(endIdx) / \(r.requestTotal)")
                        .font(.system(size: 11.5))
                        .monospacedDigit()
                        .foregroundStyle(p.textMuted)
                }

                ForEach(Array(r.items.enumerated()), id: \.element.id) { idx, item in
                    if idx > 0 { RokBotDivider() }
                    VStack(alignment: .leading, spacing: 4) {
                        HStack(spacing: 6) {
                            Text(UsageFormatting.statusLabel(item.status, isZh: isZh))
                                .font(.system(size: 10.5, weight: .bold))
                                .foregroundStyle(item.status == "failed" ? p.danger : (item.status == "ok" ? p.success : p.textSecondary))
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background((item.status == "failed" ? p.danger : (item.status == "ok" ? p.success : p.textMuted)).opacity(0.12))
                                .clipShape(Capsule())
                            Text([item.agent ?? item.agentId, item.kind.map { UsageFormatting.sceneLabel($0, isZh: isZh) }].compactMap { $0 }.joined(separator: " · "))
                                .font(.system(size: 12, weight: .medium))
                                .foregroundStyle(p.textPrimary)
                                .lineLimit(1)
                            if let subId = item.subagentId, !subId.isEmpty {
                                Text("#\(String(subId.prefix(8)))")
                                    .font(.system(size: 10, design: .monospaced))
                                    .foregroundStyle(p.accent)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(p.accent.opacity(0.12))
                                    .clipShape(Capsule())
                            }
                            Spacer()
                            if let at = item.at {
                                Text(String(at.prefix(19)).replacingOccurrences(of: "T", with: " "))
                                    .font(.system(size: 10.5, design: .monospaced))
                                    .foregroundStyle(p.textMuted)
                            }
                        }
                        Text([item.model, item.profile].compactMap { $0 }.joined(separator: " · "))
                            .font(.system(size: 11.5, design: .monospaced))
                            .foregroundStyle(p.textSecondary)
                            .lineLimit(1)
                        let cacheRate = item.effectiveCacheHitRate
                        let outputTps = item.effectiveOutputTokensPerSec
                        HStack(spacing: 6) {
                            Text("\(L10n.t("入", "In")) \(UsageFormatting.formatTokenShort(item.input)) · \(L10n.t("出", "Out")) \(UsageFormatting.formatTokenShort(item.output))")
                                .font(.system(size: 11))
                                .monospacedDigit()
                                .foregroundStyle(p.textSecondary)
                            Text("\(L10n.t("缓存", "Cache")) \(UsageFormatting.formatPercent(cacheRate))")
                                .font(.system(size: 11))
                                .monospacedDigit()
                                .foregroundStyle((cacheRate ?? 0) > 0 ? p.success : p.textMuted)
                            Spacer(minLength: 4)
                            if r.priced {
                                Text(UsageFormatting.formatCost(item.cost, currency: r.currency))
                                    .font(.system(size: 11))
                                    .monospacedDigit()
                                    .foregroundStyle(p.textMuted)
                            }
                        }
                        Text("\(L10n.t("耗时", "Dur")) \(UsageFormatting.formatDurationMs(item.durationMs.map(Double.init))) · \(L10n.t("首字", "TTFT")) \(UsageFormatting.formatDurationMs(item.ttftMs.map(Double.init))) · \(L10n.t("速度", "Speed")) \(UsageFormatting.formatRate(outputTps))")
                            .font(.system(size: 10.5))
                            .monospacedDigit()
                            .foregroundStyle(p.textMuted)
                        if let err = item.error, !err.isEmpty {
                            Text(err)
                                .font(.system(size: 11))
                                .foregroundStyle(p.danger)
                                .lineLimit(2)
                        }
                    }
                    .padding(.vertical, 3)
                }

                HStack {
                    Button {
                        RokBotHaptics.tick()
                        offset = max(0, offset - UsageReportV2.pageSize)
                        Task { await fetchReport(resetOffset: false) }
                    } label: {
                        Text(L10n.t("上一页", "Prev"))
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(canPrev ? p.textPrimary : p.textMuted)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(p.bgSurface2)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(!canPrev)

                    Spacer()

                    Button {
                        RokBotHaptics.tick()
                        offset += UsageReportV2.pageSize
                        Task { await fetchReport(resetOffset: false) }
                    } label: {
                        Text(L10n.t("下一页", "Next"))
                            .font(.system(size: 12.5, weight: .semibold))
                            .foregroundStyle(canNext ? p.textPrimary : p.textMuted)
                            .padding(.horizontal, 12)
                            .padding(.vertical, 6)
                            .background(p.bgSurface2)
                            .clipShape(Capsule())
                    }
                    .buttonStyle(.plain)
                    .disabled(!canNext)
                }
                .padding(.top, 4)
            }
            .padding(16)
        }
    }

    // MARK: - Custom Date Range & Filter Sheets (No Native DatePicker!)

    private func customRangeSheet(palette p: RokBotPalette) -> some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 14) {
                Text(L10n.t("输入起止日期 (YYYY-MM-DD)", "Enter start and end dates (YYYY-MM-DD)"))
                    .font(.system(size: 13))
                    .foregroundStyle(p.textSecondary)
                TextField("2026-12-01", text: $customFrom)
                    .font(.system(size: 15, design: .monospaced))
                    .padding(12)
                    .background(p.bgSurface2)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                TextField("2026-12-24", text: $customTo)
                    .font(.system(size: 15, design: .monospaced))
                    .padding(12)
                    .background(p.bgSurface2)
                    .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                Spacer()
            }
            .padding(16)
            .background(p.bgPaper.ignoresSafeArea())
            .navigationTitle(L10n.t("自定义日期范围", "Custom Range"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("取消", "Cancel")) { showCustomRangeSheet = false }
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button(L10n.t("应用", "Apply")) {
                        showCustomRangeSheet = false
                        range = "custom"
                        selectedBucketLabel = nil
                        Task { await fetchReport(resetOffset: true) }
                    }
                }
            }
        }
        .presentationDetents([.medium])
    }

    private func filterSheet(report r: UsageReportV2, palette p: RokBotPalette) -> some View {
        NavigationStack {
            List {
                ForEach(UsageReportV2.filterKeys, id: \.self) { key in
                    let opts = r.options[key] ?? []
                    if !opts.isEmpty {
                        Section(UsageFormatting.dimensionLabel(key, isZh: isZh)) {
                            ForEach(opts) { opt in
                                let selected = filters[key] == opt.key
                                Button {
                                    RokBotHaptics.tick()
                                    if selected { filters.removeValue(forKey: key) } else { filters[key] = opt.key }
                                    showFilterSheet = false
                                    Task { await fetchReport(resetOffset: true) }
                                } label: {
                                    HStack {
                                        Text(opt.label ?? (key == "kind" ? UsageFormatting.sceneLabel(opt.key, isZh: isZh) : (opt.key == UsageReportV2.noneKey ? L10n.t("未记录", "Unrecorded") : opt.key)))
                                            .foregroundStyle(p.textPrimary)
                                        Spacer()
                                        Text("\(opt.requests)")
                                            .font(.caption.monospacedDigit())
                                            .foregroundStyle(p.textMuted)
                                        if selected {
                                            Image(systemName: "checkmark").foregroundStyle(p.textPrimary)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            .navigationTitle(L10n.t("筛选条件", "Filters"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(L10n.t("关闭", "Close")) { showFilterSheet = false }
                }
            }
        }
    }

    private func roleBreakdownCard(report r: UsageReportV2, palette p: RokBotPalette) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            Text(L10n.t("按执行角色拆分对比", "By Execution Role"))
                .font(.system(size: 12.5, weight: .semibold))
                .foregroundStyle(p.textSecondary)
                .padding(.horizontal, 2)
            LazyVGrid(columns: [GridItem(.flexible(), spacing: 8), GridItem(.flexible(), spacing: 8)], spacing: 8) {
                ForEach(r.roleBreakdown) { rb in
                    let selected = filters["role"] == rb.role
                    Button {
                        RokBotHaptics.tick()
                        if selected {
                            filters.removeValue(forKey: "role")
                        } else {
                            filters["role"] = rb.role
                        }
                        Task { await fetchReport(resetOffset: true) }
                    } label: {
                        VStack(alignment: .leading, spacing: 4) {
                            HStack {
                                Text(isZh ? rb.labelZh : rb.labelEn)
                                    .font(.system(size: 11.5, weight: .medium))
                                    .foregroundStyle(p.textSecondary)
                                    .lineLimit(1)
                                Spacer()
                                Text("\(Int((rb.share * 100).rounded()))%")
                                    .font(.system(size: 11).monospacedDigit())
                                    .foregroundStyle(p.textMuted)
                            }
                            Text(UsageFormatting.formatCount(rb.totals.total, isZh: isZh))
                                .font(.system(size: 16, weight: .bold).monospacedDigit())
                                .foregroundStyle(p.textPrimary)
                            HStack {
                                Text("\(L10n.t("缓存", "Cache")) \(UsageFormatting.formatPercent(rb.totals.cacheHitRate))")
                                    .foregroundStyle((rb.totals.cacheHitRate ?? 0) > 0 ? p.success : p.textMuted)
                                Spacer()
                                Text(UsageFormatting.formatDurationMs(rb.totals.avgDurationMs))
                                    .foregroundStyle(p.textMuted)
                            }
                            .font(.system(size: 10.5).monospacedDigit())
                        }
                        .padding(11)
                        .background(selected ? p.accent.opacity(0.12) : p.bgCard)
                        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                        .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(selected ? p.accent : p.borderSubtle, lineWidth: 1))
                    }
                    .buttonStyle(.plain)
                }
            }
        }
    }

    private func displayRowLabel(_ row: UsageDimensionRowV2, dim: String) -> String {
        if let lbl = row.label, !lbl.isEmpty { return lbl }
        if dim == "kind" { return UsageFormatting.sceneLabel(row.key, isZh: isZh) }
        if row.key == UsageReportV2.noneKey { return L10n.t("未记录", "Unrecorded") }
        return row.key
    }

    // MARK: - Networking

    private func fetchReport(resetOffset: Bool) async {
        if resetOffset { offset = 0 }
        isLoading = true
        errorMessage = nil
        let effectiveScope = isMember ? "self" : scopeMode
        defer { isLoading = false }
        do {
            do {
                let json = try await session.http.getUsageReportV2(
                    range: range,
                    from: range == "custom" ? customFrom : nil,
                    to: range == "custom" ? customTo : nil,
                    scope: effectiveScope,
                    filters: filters,
                    offset: offset,
                    limit: UsageReportV2.pageSize
                )
                report = UsageReportV2Parser.parse(json, requestedRange: range, requestedScope: effectiveScope, usedLegacyFallback: false)
            } catch let err as RokBotError where err.statusCode == 404 {
                let legacy = try await session.http.getUsage(period: range == "custom" ? "7d" : range)
                report = UsageReportV2Parser.parse(legacy, requestedRange: range, requestedScope: effectiveScope, usedLegacyFallback: true)
            }
        } catch {
            errorMessage = error.localizedDescription
        }
    }

    private func exportCSV() async {
        guard let report else { return }
        isExporting = true
        defer { isExporting = false }
        let effectiveScope = isMember ? "self" : scopeMode
        let csv: String
        if !report.usedLegacyFallback,
           let remote = try? await session.http.getUsageReportCSVV2(
               range: range,
               from: range == "custom" ? customFrom : nil,
               to: range == "custom" ? customTo : nil,
               scope: effectiveScope,
               filters: filters
           ),
           !remote.isEmpty {
            csv = remote
        } else {
            csv = report.toFallbackCSV()
        }
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("rokbot-usage-\(range).csv")
        if (try? csv.write(to: url, atomically: true, encoding: .utf8)) != nil {
            shareFileURL = url
            showShareSheet = true
        }
    }
}

private struct UsageShareSheet: UIViewControllerRepresentable {
    let url: URL
    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [url], applicationActivities: nil)
    }
    func updateUIViewController(_ uiViewController: UIActivityViewController, context: Context) {}
}
