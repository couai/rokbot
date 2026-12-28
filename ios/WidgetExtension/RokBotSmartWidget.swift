import AppIntents
import RokBotCore
import SwiftUI
import WidgetKit

// MARK: - Timeline Entry & Provider

struct RokBotSmartWidgetEntry: TimelineEntry {
    let date: Date
    let snapshot: WidgetDeckSnapshot
    let style: WidgetStyleConfig
    let hero: WidgetDeckItem?
    let quickJump: [WidgetDeckItem]
    let wallItems: [WidgetDeckItem]
    let rotationIndex: Int
    let rotationTotal: Int
    let relevance: TimelineEntryRelevance?

    static func make(
        date: Date,
        snapshot: WidgetDeckSnapshot,
        style: WidgetStyleConfig = .default,
        rotationOffset: Int = 0,
        manual: Bool = false
    ) -> RokBotSmartWidgetEntry {
        let all = snapshot.items
        guard !all.isEmpty else {
            return RokBotSmartWidgetEntry(
                date: date,
                snapshot: snapshot,
                style: style,
                hero: nil,
                quickJump: [],
                wallItems: [],
                rotationIndex: 0,
                rotationTotal: 1,
                relevance: nil
            )
        }

        let lockHero = all[0].tier == .attention || (!manual && !style.autoRotate)
        let rotatedSnap = lockHero
            ? snapshot.withRotation(offset: 0, manual: false)
            : snapshot.withRotation(offset: rotationOffset, manual: manual)
        let hero = rotatedSnap.hero ?? all.first
        let quickJump = rotatedSnap.quickJump
        let wallItems = Array(all.prefix(4))

        let relScore = Float(max(0, min(100, hero?.relevanceScore ?? 20)))
        let relDuration: TimeInterval = lockHero ? 1800 : TimeInterval(max(180, snapshot.suggestedRefreshSec))
        return RokBotSmartWidgetEntry(
            date: date,
            snapshot: rotatedSnap,
            style: style,
            hero: hero,
            quickJump: quickJump,
            wallItems: wallItems,
            rotationIndex: rotatedSnap.rotationIndex,
            rotationTotal: rotatedSnap.rotationTotal,
            relevance: TimelineEntryRelevance(score: relScore, duration: relDuration)
        )
    }

    static var placeholder: RokBotSmartWidgetEntry {
        let items: [WidgetDeckItem] = [
            WidgetDeckItem(
                agentId: "nova",
                name: "Nova",
                avatarShape: "blob",
                avatarColor: "blue",
                tier: .unread,
                statusKind: .unread,
                reasonCode: "unread",
                reasonLabelZh: "刚刚",
                reasonLabelEn: "Just now",
                preview: "杭州午后转小雨，已将 15:00 日程提醒提前 15 分钟。",
                score: 580,
                relevanceScore: 72,
                unreadCount: 1,
                voiceEnabled: true,
                deepLink: "rokbot-local://agent/nova?from=widget",
                voiceDeepLink: "rokbot-local://agent/nova?voice=1&from=widget"
            ),
            WidgetDeckItem(
                agentId: "pixel",
                name: "Pixel",
                avatarShape: "cloud",
                avatarColor: "purple",
                tier: .running,
                statusKind: .running,
                reasonCode: "running",
                reasonLabelZh: "进行中",
                reasonLabelEn: "Running",
                preview: "正在整理发布日志…",
                score: 760,
                relevanceScore: 85,
                voiceEnabled: true,
                deepLink: "rokbot-local://agent/pixel?from=widget",
                voiceDeepLink: "rokbot-local://agent/pixel?voice=1&from=widget"
            ),
            WidgetDeckItem(
                agentId: "echo",
                name: "Echo",
                avatarShape: "heart",
                avatarColor: "pink",
                tier: .scene,
                statusKind: .idle,
                reasonCode: "time_habit",
                reasonLabelZh: "晚间常用",
                reasonLabelEn: "Evening",
                preview: "今天想练习哪段口语？",
                score: 320,
                relevanceScore: 45,
                voiceEnabled: true,
                deepLink: "rokbot-local://agent/echo?from=widget",
                voiceDeepLink: "rokbot-local://agent/echo?voice=1&from=widget"
            ),
            WidgetDeckItem(
                agentId: "scout",
                name: "Scout",
                avatarShape: "hex",
                avatarColor: "green",
                tier: .frequent,
                statusKind: .idle,
                reasonCode: "pinned",
                reasonLabelZh: "常用",
                reasonLabelEn: "Pinned",
                preview: "每日简报已就绪",
                score: 180,
                relevanceScore: 25,
                voiceEnabled: true,
                deepLink: "rokbot-local://agent/scout?from=widget",
                voiceDeepLink: "rokbot-local://agent/scout?voice=1&from=widget"
            ),
        ]
        let snap = WidgetDeckSnapshot(
            isPaired: true,
            counts: WidgetDeckCounts(total: 4, attention: 0, running: 1, unread: 1),
            hero: items[0],
            quickJump: Array(items.dropFirst().prefix(3)),
            items: items
        )
        return .make(date: Date(), snapshot: snap)
    }
}

struct RokBotSmartWidgetProvider: TimelineProvider {
    func placeholder(in context: Context) -> RokBotSmartWidgetEntry {
        .placeholder
    }

    func getSnapshot(in context: Context, completion: @escaping (RokBotSmartWidgetEntry) -> Void) {
        let style = WidgetDeckSharedStore.loadStyle()
        if context.isPreview {
            let ph = RokBotSmartWidgetEntry.placeholder
            completion(.make(date: Date(), snapshot: ph.snapshot, style: style))
            return
        }
        let snap = WidgetDeckSharedStore.load() ?? .unpaired()
        if let manualOffset = WidgetDeckSharedStore.currentManualRotationOffset(for: snap) {
            completion(.make(date: Date(), snapshot: snap, style: style, rotationOffset: manualOffset, manual: true))
        } else {
            completion(.make(date: Date(), snapshot: snap, style: style))
        }
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<RokBotSmartWidgetEntry>) -> Void) {
        let now = Date()
        let snap = WidgetDeckSharedStore.load() ?? .unpaired(now: now)
        let style = WidgetDeckSharedStore.loadStyle()

        guard snap.isPaired, !snap.items.isEmpty else {
            let entry = RokBotSmartWidgetEntry.make(date: now, snapshot: snap, style: style)
            let nextReload = Calendar.current.date(byAdding: .minute, value: 30, to: now) ?? now.addingTimeInterval(1800)
            completion(Timeline(entries: [entry], policy: .after(nextReload)))
            return
        }

        if let manualOffset = WidgetDeckSharedStore.currentManualRotationOffset(for: snap) {
            let entry = RokBotSmartWidgetEntry.make(date: now, snapshot: snap, style: style, rotationOffset: manualOffset, manual: true)
            let nextReload = now.addingTimeInterval(TimeInterval(max(300, snap.suggestedRefreshSec)))
            completion(Timeline(entries: [entry], policy: .after(nextReload)))
            return
        }

        // Build gentle smart rotation entries without burning background reload budget.
        let lockHero = snap.items[0].tier == .attention || !style.autoRotate
        let carouselSize = min(3, snap.items.count)
        let runningInTop = snap.items.prefix(carouselSize).filter { $0.tier == .running }.count
        let rotatableCount: Int
        if lockHero || runningInTop == 1 {
            rotatableCount = 1
        } else if runningInTop >= 2 {
            rotatableCount = runningInTop
        } else {
            rotatableCount = carouselSize
        }
        let stepSec = TimeInterval(max(180, min(1800, snap.suggestedRefreshSec)))

        var entries: [RokBotSmartWidgetEntry] = []
        for idx in 0..<rotatableCount {
            let entryDate = now.addingTimeInterval(Double(idx) * stepSec)
            entries.append(.make(date: entryDate, snapshot: snap, style: style, rotationOffset: idx, manual: false))
        }
        let nextReload = now.addingTimeInterval(Double(rotatableCount) * stepSec)
        completion(Timeline(entries: entries, policy: .after(nextReload)))
    }
}

// MARK: - Widget Definition

struct RokBotSmartWidget: Widget {
    let kind: String = WidgetDeckSharedStore.widgetKind

    var body: some WidgetConfiguration {
        StaticConfiguration(kind: kind, provider: RokBotSmartWidgetProvider()) { entry in
            RokBotSmartWidgetEntryView(entry: entry)
        }
        .configurationDisplayName(isChineseLocale ? "RokBot 智能焦点" : "RokBot Smart Focus")
        .description(
            isChineseLocale
                ? "自动浮现待处理、进行中与此时常用的 Bot，一步直达对话或语音。"
                : "Surfaces active, unread, and context-aware Bots for one-tap chat or voice."
        )
        .supportedFamilies([.systemMedium, .systemSmall])
        .contentMarginsDisabled()
    }

    private var isChineseLocale: Bool {
        Locale.preferredLanguages.first?.lowercased().hasPrefix("zh") == true
    }
}

// MARK: - Minimalist Adaptive Views (Plan 1 Medium + Plan 2 Small)

private struct RokBotSmartWidgetEntryView: View {
    let entry: RokBotSmartWidgetEntry
    @Environment(\.widgetFamily) private var family
    @Environment(\.colorScheme) private var scheme

    private var isZh: Bool {
        Locale.preferredLanguages.first?.lowercased().hasPrefix("zh") == true
    }

    private var palette: WidgetStyleHexPalette {
        WidgetStylePalette.resolve(
            style: entry.style,
            heroColorKey: entry.hero?.avatarColor,
            isSystemDark: scheme == .dark
        )
    }

    private var effectiveDark: Bool { palette.isDark }
    private var bgSurface: Color { Color(hex: palette.cardBgHex) }
    private var surfaceSecondary: Color { Color(hex: palette.tileBgHex) }
    private var textPrimary: Color { Color(hex: palette.textPrimaryHex) }
    private var textSecondary: Color { Color(hex: palette.textSecondaryHex) }
    private var textMuted: Color { Color(hex: palette.textMutedHex) }
    private var hairline: Color { Color(hex: palette.hairlineHex).opacity(palette.hairlineAlpha) }

    var body: some View {
        Group {
            if !entry.snapshot.isPaired {
                unpairedView
            } else if let hero = entry.hero {
                switch family {
                case .systemSmall:
                    if entry.wallItems.count >= 2 {
                        smallWallView(items: entry.wallItems, leadHero: hero)
                    } else {
                        smallSingleHeroView(hero: hero)
                    }
                default:
                    mediumPlan1View(hero: hero, quickJump: entry.quickJump)
                }
            } else {
                emptyBotsView
            }
        }
        .containerBackground(bgSurface, for: .widget)
    }

    // MARK: Plan 1 — 4×2 Medium: 1 Hero + 3 Direct Quick-Jump (Zero Text Buttons)

    @ViewBuilder
    private func mediumPlan1View(hero: WidgetDeckItem, quickJump: [WidgetDeckItem]) -> some View {
        let isCompact = entry.style.isCompact
        VStack(alignment: .leading, spacing: 0) {
            // Top Hero Zone
            HStack(alignment: .top, spacing: isCompact ? 10 : 12) {
                Link(destination: hero.chatURL ?? URL(string: "rokbot-local://home")!) {
                    HStack(alignment: .center, spacing: isCompact ? 10 : 12) {
                        WidgetOrganicAvatarView(
                            shapeKey: hero.avatarShape,
                            colorKey: hero.avatarColor,
                            statusKind: hero.statusKind,
                            size: isCompact ? 40 : 46,
                            ringColor: bgSurface,
                            isDark: effectiveDark
                        )

                        VStack(alignment: .leading, spacing: isCompact ? 2 : 4) {
                            HStack(alignment: .firstTextBaseline, spacing: 6) {
                                Text(hero.name)
                                    .font(.system(size: isCompact ? 15 : 16, weight: .semibold))
                                    .foregroundStyle(textPrimary)
                                    .lineLimit(1)

                                Text(hero.displayReason(isChinese: isZh))
                                    .font(.system(size: 11.5, weight: .medium))
                                    .foregroundStyle(reasonTextColor(hero.statusKind))
                                    .lineLimit(1)
                            }

                            if entry.style.showPreview {
                                Text(hero.displayPreview(isChinese: isZh))
                                    .font(.system(size: isCompact ? 12.5 : 13.5, weight: .regular))
                                    .foregroundStyle(textSecondary)
                                    .lineLimit(isCompact ? 1 : 2)
                                    .multilineTextAlignment(.leading)
                                    .fixedSize(horizontal: false, vertical: true)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
                }

                if entry.rotationTotal >= 2, entry.snapshot.items.first?.tier != .attention {
                    Button(intent: CycleSmartWidgetHeroIntent()) {
                        HStack(spacing: 3) {
                            ForEach(0..<entry.rotationTotal, id: \.self) { idx in
                                Capsule()
                                    .fill(idx == entry.rotationIndex ? textPrimary : textMuted.opacity(0.6))
                                    .frame(width: idx == entry.rotationIndex ? 10 : 4, height: 4)
                            }
                            Text("›")
                                .font(.system(size: 10, weight: .bold))
                                .foregroundStyle(textSecondary)
                        }
                        .padding(.horizontal, 7)
                        .padding(.vertical, 5)
                        .background(surfaceSecondary, in: Capsule())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(isZh ? "切换下一个 Bot" : "Next Bot")
                }

                // Optional single minimalist circular voice button (non-group only)
                if entry.style.showVoiceButton, let voiceURL = hero.voiceURL {
                    Link(destination: voiceURL) {
                        Image(systemName: "mic.fill")
                            .font(.system(size: 13.5, weight: .semibold))
                            .foregroundStyle(textPrimary)
                            .frame(width: isCompact ? 30 : 32, height: isCompact ? 30 : 32)
                            .background(surfaceSecondary)
                            .clipShape(Circle())
                    }
                    .accessibilityLabel(isZh ? "语音通话" : "Voice Call")
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)

            if !quickJump.isEmpty {
                Rectangle()
                    .fill(hairline)
                    .frame(height: 0.5)
                    .padding(.vertical, isCompact ? 7 : 10)

                // Bottom 3 Direct Quick-Jump Bots (1-tap straight into chat)
                HStack(spacing: isCompact ? 6 : 8) {
                    ForEach(quickJump.prefix(3)) { item in
                        Link(destination: item.chatURL ?? URL(string: "rokbot-local://home")!) {
                            HStack(spacing: 6) {
                                WidgetOrganicAvatarView(
                                    shapeKey: item.avatarShape,
                                    colorKey: item.avatarColor,
                                    statusKind: item.statusKind,
                                    size: isCompact ? 20 : 22,
                                    ringColor: bgSurface,
                                    isDark: effectiveDark
                                )
                                Text(item.name)
                                    .font(.system(size: isCompact ? 12 : 12.5, weight: .medium))
                                    .foregroundStyle(textPrimary)
                                    .lineLimit(1)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
            }
        }
        .padding(.horizontal, isCompact ? 12 : 16)
        .padding(.vertical, isCompact ? 10 : 14)
        .widgetURL(hero.chatURL ?? URL(string: "rokbot-local://home"))
    }

    // MARK: Plan 2 — 2×2 Small: Pure 4-Grid Bot Wall

    @ViewBuilder
    private func smallWallView(items: [WidgetDeckItem], leadHero: WidgetDeckItem) -> some View {
        let isCompact = entry.style.isCompact
        let gap: CGFloat = isCompact ? 6 : 8
        let topRow = Array(items.prefix(2))
        let bottomRow = Array(items.dropFirst(2).prefix(2))

        VStack(spacing: gap) {
            HStack(spacing: gap) {
                ForEach(topRow) { item in
                    smallWallCell(item)
                }
                if topRow.count == 1 {
                    Spacer(minLength: 0).frame(maxWidth: .infinity)
                }
            }
            if !bottomRow.isEmpty {
                HStack(spacing: gap) {
                    ForEach(bottomRow) { item in
                        smallWallCell(item)
                    }
                    if bottomRow.count == 1 {
                        Spacer(minLength: 0).frame(maxWidth: .infinity)
                    }
                }
            }
        }
        .padding(isCompact ? 8 : 10)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .widgetURL(leadHero.chatURL ?? URL(string: "rokbot-local://home"))
    }

    @ViewBuilder
    private func smallWallCell(_ item: WidgetDeckItem) -> some View {
        let isCompact = entry.style.isCompact
        VStack(spacing: isCompact ? 2 : 3) {
            WidgetOrganicAvatarView(
                shapeKey: item.avatarShape,
                colorKey: item.avatarColor,
                statusKind: item.statusKind,
                size: isCompact ? 28 : 32,
                ringColor: surfaceSecondary,
                isDark: effectiveDark
            )
            Text(item.name)
                .font(.system(size: isCompact ? 11 : 11.5, weight: .medium))
                .foregroundStyle(textPrimary)
                .lineLimit(1)
            Text(compactStatusLabel(item))
                .font(.system(size: 9.5, weight: .regular))
                .foregroundStyle(item.statusKind == .idle ? textMuted : reasonTextColor(item.statusKind))
                .lineLimit(1)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(surfaceSecondary, in: RoundedRectangle(cornerRadius: isCompact ? 12 : 14, style: .continuous))
    }

    @ViewBuilder
    private func smallSingleHeroView(hero: WidgetDeckItem) -> some View {
        let isCompact = entry.style.isCompact
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                WidgetOrganicAvatarView(
                    shapeKey: hero.avatarShape,
                    colorKey: hero.avatarColor,
                    statusKind: hero.statusKind,
                    size: 40,
                    ringColor: bgSurface,
                    isDark: effectiveDark
                )
                Spacer()
                Text(compactStatusLabel(hero))
                    .font(.system(size: 11, weight: .medium))
                    .foregroundStyle(reasonTextColor(hero.statusKind))
                    .lineLimit(1)
            }
            Spacer(minLength: 0)
            Text(hero.name)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(textPrimary)
                .lineLimit(1)
            if entry.style.showPreview {
                Text(hero.displayPreview(isChinese: isZh))
                    .font(.system(size: 12.5, weight: .regular))
                    .foregroundStyle(textSecondary)
                    .lineLimit(isCompact ? 1 : 2)
            }
        }
        .padding(isCompact ? 10 : 14)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .widgetURL(hero.chatURL ?? URL(string: "rokbot-local://home"))
    }

    private var unpairedView: some View {
        VStack(alignment: .leading, spacing: 8) {
            WidgetOrganicAvatarView(
                shapeKey: "squircle",
                colorKey: "black",
                statusKind: .idle,
                size: 38,
                ringColor: bgSurface,
                isDark: scheme == .dark
            )
            Spacer(minLength: 0)
            Text("RokBot")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(textPrimary)
            Text(isZh ? "轻触连接你的 RokBot Host" : "Tap to connect your RokBot Host")
                .font(.system(size: 12.5))
                .foregroundStyle(textSecondary)
                .lineLimit(2)
        }
        .padding(16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .widgetURL(URL(string: "rokbot-local://home"))
    }

    private var emptyBotsView: some View {
        VStack(alignment: .leading, spacing: 8) {
            WidgetOrganicAvatarView(
                shapeKey: "blob",
                colorKey: "blue",
                statusKind: .idle,
                size: 38,
                ringColor: bgSurface,
                isDark: scheme == .dark
            )
            Spacer(minLength: 0)
            Text("RokBot")
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(textPrimary)
            Text(isZh ? "点按创建你的第一个 Bot" : "Tap to create your first Bot")
                .font(.system(size: 12.5))
                .foregroundStyle(textSecondary)
                .lineLimit(2)
        }
        .padding(16)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .widgetURL(URL(string: "rokbot-local://home"))
    }

    private func compactStatusLabel(_ item: WidgetDeckItem) -> String {
        item.compactStatusLabel(isChinese: isZh)
    }

    private func reasonTextColor(_ status: WidgetDeckStatusKind) -> Color {
        switch status {
        case .pending: return Color(hex: palette.pendingHex)
        case .running: return Color(hex: palette.runningHex)
        case .unread: return Color(hex: palette.unreadHex)
        case .idle: return textMuted
        }
    }
}

// MARK: - Authentic RokBot Organic Avatar Shape Renderer

private struct WidgetOrganicAvatarView: View {
    let shapeKey: String
    let colorKey: String
    let statusKind: WidgetDeckStatusKind
    let size: CGFloat
    let ringColor: Color
    let isDark: Bool

    private var fillHex: String {
        let canonical = AvatarHelpers.canonicalColorId(colorKey) ?? "blue"
        if let swatch = AvatarHelpers.allPalette.first(where: { $0.id == canonical }) {
            return isDark ? swatch.darkHex : swatch.hex
        }
        return isDark ? "#2A92FE" : "#1084FE"
    }

    private var eyeColor: Color {
        // Pure white dark-mode swatch for "black" uses dark eyes for crisp contrast.
        let canonical = AvatarHelpers.canonicalColorId(colorKey) ?? "blue"
        if isDark && canonical == "black" {
            return Color(hex: "#141414")
        }
        return .white
    }

    private var statusDotColor: Color? {
        switch statusKind {
        case .pending: return isDark ? Color(hex: "#FBBF24") : Color(hex: "#D97706")
        case .running: return isDark ? Color(hex: "#4ADE80") : Color(hex: "#16A34A")
        case .unread: return isDark ? Color(hex: "#60A5FA") : Color(hex: "#2563EB")
        case .idle: return nil
        }
    }

    var body: some View {
        let dotSize = max(7, size * 0.24)
        ZStack(alignment: .bottomTrailing) {
            ZStack {
                OrganicSvgShape(shapeKey: shapeKey)
                    .fill(Color(hex: fillHex))

                // Twin vertical pill eyes
                HStack(spacing: size * 0.14) {
                    Capsule()
                        .fill(eyeColor)
                        .frame(width: max(2.2, size * 0.115), height: max(5.2, size * 0.25))
                    Capsule()
                        .fill(eyeColor)
                        .frame(width: max(2.2, size * 0.115), height: max(5.2, size * 0.25))
                }
                .offset(y: -size * 0.03)
            }
            .frame(width: size, height: size)

            if let dotColor = statusDotColor {
                Circle()
                    .fill(dotColor)
                    .frame(width: dotSize, height: dotSize)
                    .overlay(
                        Circle().stroke(ringColor, lineWidth: max(1.5, size * 0.045))
                    )
                    .offset(x: 1, y: 1)
            }
        }
        .frame(width: size, height: size)
    }
}

private struct OrganicSvgShape: Shape {
    let shapeKey: String

    func path(in rect: CGRect) -> Path {
        let key = RokBotAvatarShapeCatalog.normalizeShapeKey(shapeKey)
        let d = RokBotAvatarShapeCatalog.svgPaths[key] ?? RokBotAvatarShapeCatalog.svgPaths["blob"] ?? ""
        guard !d.isEmpty else {
            return Path(ellipseIn: rect)
        }
        let unit = Self.parseUnitPath(d)
        var t = CGAffineTransform(translationX: rect.minX, y: rect.minY)
        t = t.scaledBy(x: rect.width / 100.0, y: rect.height / 100.0)
        return unit.applying(t)
    }

    private static func parseUnitPath(_ d: String) -> Path {
        var path = Path()
        let chars = Array(d)
        let n = chars.count
        var i = 0
        var cmd: Character = "M"

        func skipSep() {
            while i < n && (chars[i] == " " || chars[i] == "," || chars[i] == "\n" || chars[i] == "\t") {
                i += 1
            }
        }

        func nextNum() -> CGFloat {
            skipSep()
            let start = i
            if i < n && (chars[i] == "-" || chars[i] == "+") { i += 1 }
            while i < n && (chars[i].isNumber || chars[i] == ".") { i += 1 }
            return CGFloat(Double(String(chars[start..<i])) ?? 0)
        }

        while i < n {
            skipSep()
            guard i < n else { break }
            let ch = chars[i]
            if ch.isLetter {
                cmd = ch
                i += 1
                if cmd == "Z" || cmd == "z" {
                    path.closeSubpath()
                }
                continue
            }
            switch cmd {
            case "M":
                let x = nextNum()
                let y = nextNum()
                path.move(to: CGPoint(x: x, y: y))
                cmd = "L"
            case "L":
                let x = nextNum()
                let y = nextNum()
                path.addLine(to: CGPoint(x: x, y: y))
            case "C":
                let x1 = nextNum(), y1 = nextNum()
                let x2 = nextNum(), y2 = nextNum()
                let x = nextNum(), y = nextNum()
                path.addCurve(to: CGPoint(x: x, y: y), control1: CGPoint(x: x1, y: y1), control2: CGPoint(x: x2, y: y2))
            case "Q":
                let x1 = nextNum(), y1 = nextNum()
                let x = nextNum(), y = nextNum()
                path.addQuadCurve(to: CGPoint(x: x, y: y), control: CGPoint(x: x1, y: y1))
            default:
                i += 1
            }
        }
        return path
    }
}

private extension Color {
    init(hex: String) {
        let cleaned = hex.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
        var int: UInt64 = 0
        Scanner(string: cleaned).scanHexInt64(&int)
        let r = Double((int >> 16) & 0xFF) / 255.0
        let g = Double((int >> 8) & 0xFF) / 255.0
        let b = Double(int & 0xFF) / 255.0
        self.init(red: r, green: g, blue: b)
    }
}
