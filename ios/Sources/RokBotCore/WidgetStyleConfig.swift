import Foundation

// MARK: - Home Screen Widget Style Configuration

public enum WidgetSurfaceStyle: String, CaseIterable, Sendable, Codable, Equatable, Identifiable {
    case minimal
    case tinted
    case monochrome

    public var id: String { rawValue }

    public var displayNameZh: String {
        switch self {
        case .minimal: return "纯净极简"
        case .tinted: return "柔色氛围"
        case .monochrome: return "墨黑质感"
        }
    }

    public var displayNameEn: String {
        switch self {
        case .minimal: return "Minimal"
        case .tinted: return "Tinted"
        case .monochrome: return "Ink"
        }
    }
}

public enum WidgetColorMode: String, CaseIterable, Sendable, Codable, Equatable, Identifiable {
    case system
    case light
    case dark

    public var id: String { rawValue }

    public var displayNameZh: String {
        switch self {
        case .system: return "跟随系统"
        case .light: return "始终浅色"
        case .dark: return "始终深色"
        }
    }

    public var displayNameEn: String {
        switch self {
        case .system: return "System"
        case .light: return "Light"
        case .dark: return "Dark"
        }
    }

    public var shortLabelZh: String {
        switch self {
        case .system: return "跟随系统"
        case .light: return "浅色"
        case .dark: return "深色"
        }
    }
}

public enum WidgetDensity: String, CaseIterable, Sendable, Codable, Equatable, Identifiable {
    case comfortable
    case compact

    public var id: String { rawValue }

    public var displayNameZh: String {
        switch self {
        case .comfortable: return "舒展"
        case .compact: return "紧致"
        }
    }

    public var displayNameEn: String {
        switch self {
        case .comfortable: return "Standard"
        case .compact: return "Compact"
        }
    }
}

public struct WidgetStyleConfig: Sendable, Codable, Equatable {
    public var surfaceStyle: WidgetSurfaceStyle
    public var colorMode: WidgetColorMode
    public var density: WidgetDensity
    public var showVoiceButton: Bool
    public var showPreview: Bool
    public var autoRotate: Bool

    public static let `default` = WidgetStyleConfig()

    public init(
        surfaceStyle: WidgetSurfaceStyle = .minimal,
        colorMode: WidgetColorMode = .system,
        density: WidgetDensity = .comfortable,
        showVoiceButton: Bool = true,
        showPreview: Bool = true,
        autoRotate: Bool = true
    ) {
        self.surfaceStyle = surfaceStyle
        self.colorMode = colorMode
        self.density = density
        self.showVoiceButton = showVoiceButton
        self.showPreview = showPreview
        self.autoRotate = autoRotate
    }

    public var isCompact: Bool {
        density == .compact
    }

    public func surfaceLabel(isChinese: Bool) -> String {
        isChinese ? surfaceStyle.displayNameZh : surfaceStyle.displayNameEn
    }

    public func summaryLabel(isChinese: Bool) -> String {
        isChinese ? surfaceStyle.displayNameZh : surfaceStyle.displayNameEn
    }
}

public struct WidgetStyleHexPalette: Sendable, Equatable {
    public let cardBgHex: String
    public let tileBgHex: String
    public let borderHex: String
    public let borderAlpha: Double
    public let hairlineHex: String
    public let hairlineAlpha: Double
    public let textPrimaryHex: String
    public let textSecondaryHex: String
    public let textMutedHex: String
    public let pendingHex: String
    public let runningHex: String
    public let unreadHex: String
    public let isDark: Bool
}

public enum WidgetStylePalette {
    public static func resolve(
        style: WidgetStyleConfig,
        heroColorKey: String?,
        isSystemDark: Bool
    ) -> WidgetStyleHexPalette {
        let effectiveDark: Bool
        switch style.colorMode {
        case .light: effectiveDark = false
        case .dark: effectiveDark = true
        case .system: effectiveDark = isSystemDark
        }
        return resolveForScheme(style: style, heroColorKey: heroColorKey, forceDark: effectiveDark)
    }

    public static func resolveForScheme(
        style: WidgetStyleConfig,
        heroColorKey: String?,
        forceDark: Bool
    ) -> WidgetStyleHexPalette {
        let pending = forceDark ? "#FBBF24" : "#D97706"
        let running = forceDark ? "#4ADE80" : "#16A34A"
        let unread = forceDark ? "#60A5FA" : "#2563EB"

        switch style.surfaceStyle {
        case .tinted:
            let accent = resolveAccentHex(heroColorKey: heroColorKey, isDark: forceDark)
            if forceDark {
                return WidgetStyleHexPalette(
                    cardBgHex: blendHex(base: "#16161A", tint: accent, ratio: 0.16),
                    tileBgHex: blendHex(base: "#1E1E24", tint: accent, ratio: 0.24),
                    borderHex: accent,
                    borderAlpha: 0.24,
                    hairlineHex: accent,
                    hairlineAlpha: 0.18,
                    textPrimaryHex: "#F5F5F7",
                    textSecondaryHex: "#B4B4BE",
                    textMutedHex: "#848490",
                    pendingHex: pending,
                    runningHex: running,
                    unreadHex: unread,
                    isDark: true
                )
            }
            return WidgetStyleHexPalette(
                cardBgHex: blendHex(base: "#FFFFFF", tint: accent, ratio: 0.10),
                tileBgHex: blendHex(base: "#FFFFFF", tint: accent, ratio: 0.16),
                borderHex: accent,
                borderAlpha: 0.18,
                hairlineHex: accent,
                hairlineAlpha: 0.14,
                textPrimaryHex: "#141414",
                textSecondaryHex: "#55555C",
                textMutedHex: "#7A7A84",
                pendingHex: pending,
                runningHex: running,
                unreadHex: unread,
                isDark: false
            )

        case .monochrome:
            if forceDark {
                return WidgetStyleHexPalette(
                    cardBgHex: "#0B0B0D",
                    tileBgHex: "#18181C",
                    borderHex: "#FFFFFF",
                    borderAlpha: 0.13,
                    hairlineHex: "#FFFFFF",
                    hairlineAlpha: 0.10,
                    textPrimaryHex: "#FAFAFA",
                    textSecondaryHex: "#9C9CA4",
                    textMutedHex: "#6B6B73",
                    pendingHex: pending,
                    runningHex: running,
                    unreadHex: unread,
                    isDark: true
                )
            }
            return WidgetStyleHexPalette(
                cardBgHex: "#F7F6F2",
                tileBgHex: "#ECEAE3",
                borderHex: "#000000",
                borderAlpha: 0.10,
                hairlineHex: "#000000",
                hairlineAlpha: 0.08,
                textPrimaryHex: "#0F0F10",
                textSecondaryHex: "#575550",
                textMutedHex: "#86827B",
                pendingHex: pending,
                runningHex: running,
                unreadHex: unread,
                isDark: false
            )

        case .minimal:
            if forceDark {
                return WidgetStyleHexPalette(
                    cardBgHex: "#1E1E22",
                    tileBgHex: "#2C2C32",
                    borderHex: "#FFFFFF",
                    borderAlpha: 0.08,
                    hairlineHex: "#FFFFFF",
                    hairlineAlpha: 0.08,
                    textPrimaryHex: "#F5F5F7",
                    textSecondaryHex: "#A1A1AA",
                    textMutedHex: "#71717A",
                    pendingHex: pending,
                    runningHex: running,
                    unreadHex: unread,
                    isDark: true
                )
            }
            return WidgetStyleHexPalette(
                cardBgHex: "#FFFFFF",
                tileBgHex: "#F2F2F7",
                borderHex: "#000000",
                borderAlpha: 0.06,
                hairlineHex: "#000000",
                hairlineAlpha: 0.07,
                textPrimaryHex: "#141414",
                textSecondaryHex: "#6E6E73",
                textMutedHex: "#8E8E93",
                pendingHex: pending,
                runningHex: running,
                unreadHex: unread,
                isDark: false
            )
        }
    }

    public static func resolveAccentHex(heroColorKey: String?, isDark: Bool) -> String {
        let canonical = AvatarHelpers.canonicalColorId(heroColorKey) ?? "blue"
        if canonical == "black" {
            return isDark ? "#64748B" : "#4A5568"
        }
        if let swatch = AvatarHelpers.allPalette.first(where: { $0.id == canonical }) {
            return isDark ? swatch.darkHex : swatch.hex
        }
        return isDark ? "#2A92FE" : "#1084FE"
    }

    public static func blendHex(base: String, tint: String, ratio: Double) -> String {
        let t = max(0, min(1, ratio))
        let b = parseRGB(base)
        let f = parseRGB(tint)
        let r = Int((Double(b.0) + Double(f.0 - b.0) * t).rounded()).clamped(0...255)
        let g = Int((Double(b.1) + Double(f.1 - b.1) * t).rounded()).clamped(0...255)
        let bl = Int((Double(b.2) + Double(f.2 - b.2) * t).rounded()).clamped(0...255)
        return String(format: "#%02X%02X%02X", r, g, bl)
    }

    private static func parseRGB(_ hex: String) -> (Int, Int, Int) {
        let cleaned = hex.trimmingCharacters(in: CharacterSet.alphanumerics.inverted)
        var value: UInt64 = 0
        Scanner(string: cleaned).scanHexInt64(&value)
        return (Int((value >> 16) & 0xFF), Int((value >> 8) & 0xFF), Int(value & 0xFF))
    }

    public static func samplePreviewSnapshot(isChinese: Bool) -> WidgetDeckSnapshot {
        let items: [WidgetDeckItem] = [
            WidgetDeckItem(
                agentId: "pixel",
                name: "Pixel",
                avatarShape: "cloud",
                avatarColor: "purple",
                tier: .running,
                statusKind: .running,
                reasonCode: "running",
                reasonLabelZh: "处理中",
                reasonLabelEn: "Working",
                preview: isChinese ? "正在整理本周发布日志，目前在核对多端测试结果" : "Drafting release notes and verifying mobile builds.",
                score: 780,
                relevanceScore: 85,
                progress: WidgetDeckProgress(done: 0, total: 0, currentStep: isChinese ? "整理本周发布日志 · 核对多端测试结果" : "Drafting release notes…"),
                voiceEnabled: true,
                deepLink: "rokbot-local://agent/pixel?from=widget",
                voiceDeepLink: "rokbot-local://agent/pixel?voice=1&from=widget"
            ),
            WidgetDeckItem(
                agentId: "nova",
                name: "Nova",
                avatarShape: "blob",
                avatarColor: "blue",
                tier: .unread,
                statusKind: .unread,
                reasonCode: "unread",
                reasonLabelZh: "2 条未读",
                reasonLabelEn: "2 unread",
                preview: isChinese ? "杭州午后转小雨，已提前提醒。" : "Light rain expected this afternoon.",
                score: 570,
                relevanceScore: 72,
                unreadCount: 2,
                voiceEnabled: true,
                deepLink: "rokbot-local://agent/nova?from=widget",
                voiceDeepLink: "rokbot-local://agent/nova?voice=1&from=widget"
            ),
            WidgetDeckItem(
                agentId: "scout",
                name: "Scout",
                avatarShape: "hex",
                avatarColor: "green",
                tier: .scene,
                statusKind: .idle,
                reasonCode: "routine_soon",
                reasonLabelZh: "即将运行",
                reasonLabelEn: "Up next",
                preview: isChinese ? "每日简报将在 20 分钟后触发。" : "Daily briefing starts in 20 min.",
                score: 390,
                relevanceScore: 45,
                voiceEnabled: true,
                deepLink: "rokbot-local://agent/scout?from=widget",
                voiceDeepLink: "rokbot-local://agent/scout?voice=1&from=widget"
            ),
            WidgetDeckItem(
                agentId: "echo",
                name: "Echo",
                avatarShape: "heart",
                avatarColor: "pink",
                tier: .frequent,
                statusKind: .idle,
                reasonCode: "pinned",
                reasonLabelZh: "常用",
                reasonLabelEn: "Pinned",
                preview: isChinese ? "睡前想练习 3 分钟口语吗？" : "Ready for a quick speaking warmup?",
                score: 160,
                relevanceScore: 25,
                voiceEnabled: true,
                deepLink: "rokbot-local://agent/echo?from=widget",
                voiceDeepLink: "rokbot-local://agent/echo?voice=1&from=widget"
            ),
        ]
        return WidgetDeckSnapshot(
            isPaired: true,
            counts: WidgetDeckCounts(total: 4, attention: 0, running: 1, unread: 1),
            hero: items[0],
            quickJump: Array(items.dropFirst().prefix(3)),
            items: items
        )
    }
}

private extension Int {
    func clamped(_ range: ClosedRange<Int>) -> Int {
        Swift.min(Swift.max(self, range.lowerBound), range.upperBound)
    }
}
