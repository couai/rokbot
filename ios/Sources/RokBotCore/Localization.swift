import Foundation
import SwiftUI

public struct LocaleMeta: Sendable, Hashable, Identifiable {
    public let code: String
    public let nativeName: String
    public let englishName: String
    public let isRTL: Bool
    public var id: String { code }
}

public enum AppLanguage: String, Sendable, Codable, CaseIterable, Identifiable {
    case system
    case zhCN = "zh-CN"
    case zhTW = "zh-TW"
    case en
    case af
    case ar
    case bn
    case cs
    case da
    case de
    case el
    case es
    case fi
    case fr
    case ha
    case he
    case hi
    case hu
    case id
    case it
    case ja
    case ko
    case mr
    case nb
    case nl
    case pl
    case pt
    case ptPT = "pt-PT"
    case ru
    case sl
    case sv
    case sw
    case ta
    case te
    case th
    case tr
    case uk
    case ur
    case vi

    /// Backward-compatible alias for legacy code using `.zh`.
    public static var zh: AppLanguage { .zhCN }

    public var id: String { rawValue }

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = try container.decode(String.self)
        if raw == "system" {
            self = .system
            return
        }
        self = AppLanguage.fromCode(raw)
    }

    public static func fromCode(_ raw: String?) -> AppLanguage {
        guard let raw, !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return .system
        }
        let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines).replacingOccurrences(of: "_", with: "-")
        let lower = cleaned.lowercased()
        if lower == "system" || lower == "auto" { return .system }
        if lower == "zh" || lower == "zh-cn" || lower == "zh-sg" || lower == "zh-hans" || lower.hasPrefix("zh-hans-") {
            return .zhCN
        }
        if lower == "zh-tw" || lower == "zh-hk" || lower == "zh-mo" || lower == "zh-hant" || lower.hasPrefix("zh-hant-") {
            return .zhTW
        }
        if lower == "pt-pt" || lower.hasPrefix("pt-pt-") { return .ptPT }
        if lower == "pt" || lower == "pt-br" || lower.hasPrefix("pt-br-") { return .pt }
        if lower == "no" || lower == "nb" || lower == "nn" || lower.hasPrefix("nb-") || lower.hasPrefix("nn-") || lower.hasPrefix("no-") {
            return .nb
        }
        if lower == "iw" || lower.hasPrefix("iw-") { return .he }
        if lower == "in" || lower.hasPrefix("in-") { return .id }
        if let exact = AppLanguage.allCases.first(where: { $0.rawValue.lowercased() == lower }) {
            return exact
        }
        let primary = String(lower.split(separator: "-").first ?? "")
        if let match = AppLanguage.allCases.first(where: { $0.rawValue.lowercased() == primary }) {
            return match
        }
        return .en
    }

    public var isRTL: Bool {
        switch self {
        case .ar, .he, .ur: return true
        default: return false
        }
    }

    public var nativeName: String {
        switch self {
        case .system: return L10n.t("跟随系统", "System")
        case .zhCN: return "简体中文"
        case .zhTW: return "繁體中文"
        case .en: return "English"
        case .af: return "Afrikaans"
        case .ar: return "العربية"
        case .bn: return "বাংলা"
        case .cs: return "Čeština"
        case .da: return "Dansk"
        case .de: return "Deutsch"
        case .el: return "Ελληνικά"
        case .es: return "Español"
        case .fi: return "Suomi"
        case .fr: return "Français"
        case .ha: return "Hausa"
        case .he: return "עברית"
        case .hi: return "हिन्दी"
        case .hu: return "Magyar"
        case .id: return "Bahasa Indonesia"
        case .it: return "Italiano"
        case .ja: return "日本語"
        case .ko: return "한국어"
        case .mr: return "मराठी"
        case .nb: return "Norsk bokmål"
        case .nl: return "Nederlands"
        case .pl: return "Polski"
        case .pt: return "Português (Brasil)"
        case .ptPT: return "Português (Portugal)"
        case .ru: return "Русский"
        case .sl: return "Slovenščina"
        case .sv: return "Svenska"
        case .sw: return "Kiswahili"
        case .ta: return "தமிழ்"
        case .te: return "తెలుగు"
        case .th: return "ไทย"
        case .tr: return "Türkçe"
        case .uk: return "Українська"
        case .ur: return "اردو"
        case .vi: return "Tiếng Việt"
        }
    }

    public var englishName: String {
        switch self {
        case .system: return "System"
        case .zhCN: return "Chinese (Simplified)"
        case .zhTW: return "Chinese (Traditional)"
        case .en: return "English"
        case .af: return "Afrikaans"
        case .ar: return "Arabic"
        case .bn: return "Bengali"
        case .cs: return "Czech"
        case .da: return "Danish"
        case .de: return "German"
        case .el: return "Greek"
        case .es: return "Spanish"
        case .fi: return "Finnish"
        case .fr: return "French"
        case .ha: return "Hausa"
        case .he: return "Hebrew"
        case .hi: return "Hindi"
        case .hu: return "Hungarian"
        case .id: return "Indonesian"
        case .it: return "Italian"
        case .ja: return "Japanese"
        case .ko: return "Korean"
        case .mr: return "Marathi"
        case .nb: return "Norwegian Bokmål"
        case .nl: return "Dutch"
        case .pl: return "Polish"
        case .pt: return "Portuguese (Brazil)"
        case .ptPT: return "Portuguese (Portugal)"
        case .ru: return "Russian"
        case .sl: return "Slovenian"
        case .sv: return "Swedish"
        case .sw: return "Swahili"
        case .ta: return "Tamil"
        case .te: return "Telugu"
        case .th: return "Thai"
        case .tr: return "Turkish"
        case .uk: return "Ukrainian"
        case .ur: return "Urdu"
        case .vi: return "Vietnamese"
        }
    }

    public var displayName: String { nativeName }

    public static let supportedLanguages: [AppLanguage] = allCases.filter { $0 != .system }
}

public enum AppAppearance: String, Sendable, Codable, CaseIterable, Identifiable {
    case system
    case light
    case dark

    public var id: String { rawValue }

    public var colorScheme: ColorScheme? {
        switch self {
        case .system: return nil
        case .light: return .light
        case .dark: return .dark
        }
    }

    public var displayName: String {
        switch self {
        case .system: return L10n.t("系统", "System")
        case .light: return L10n.t("浅色", "Light")
        case .dark: return L10n.t("深色", "Dark")
        }
    }
}

/// Thread-safe 38-language localization helper backed by bundled JSON packs.
public enum L10n {
    private final class State: @unchecked Sendable {
        let lock = NSLock()
        var overrideLanguage: AppLanguage = .system
        var cache: [String: [String: String]] = [:]
    }

    private static let state = State()

    public static var language: AppLanguage {
        get {
            state.lock.lock()
            defer { state.lock.unlock() }
            return state.overrideLanguage
        }
        set {
            state.lock.lock()
            state.overrideLanguage = newValue
            state.lock.unlock()
        }
    }

    public static func effectiveLocaleCode(for language: AppLanguage) -> String {
        if language != .system {
            return language.rawValue
        }
        let preferred = Locale.preferredLanguages.first ?? "en"
        let resolved = AppLanguage.fromCode(preferred)
        return resolved == .system ? "en" : resolved.rawValue
    }

    public static var effectiveLocaleCode: String {
        effectiveLocaleCode(for: language)
    }

    public static var isRTL: Bool {
        AppLanguage.fromCode(effectiveLocaleCode).isRTL
    }

    public static var locale: Locale {
        Locale(identifier: effectiveLocaleCode)
    }

    public static var isChinese: Bool {
        effectiveLocaleCode == "zh-CN"
    }

    private static func loadPack(for code: String) -> [String: String] {
        state.lock.lock()
        if let existing = state.cache[code] {
            state.lock.unlock()
            return existing
        }
        state.lock.unlock()

        var loaded: [String: String] = [:]
        let candidateURLs: [URL?] = [
            Bundle.module.url(forResource: code, withExtension: "json", subdirectory: "Resources/Locales"),
            Bundle.module.url(forResource: code, withExtension: "json", subdirectory: "Locales"),
            Bundle.main.url(forResource: code, withExtension: "json", subdirectory: "Resources/Locales"),
            Bundle.main.url(forResource: code, withExtension: "json", subdirectory: "Locales"),
        ]
        for case let url? in candidateURLs {
            if let data = try? Data(contentsOf: url),
               let dict = try? JSONDecoder().decode([String: String].self, from: data),
               !dict.isEmpty {
                loaded = dict
                break
            }
        }

        if !loaded.isEmpty {
            state.lock.lock()
            state.cache[code] = loaded
            state.lock.unlock()
        }
        return loaded
    }

    public static func t(_ zh: String, _ en: String) -> String {
        t(zh, en, language: language)
    }

    public static func t(_ zh: String, _ en: String, language: AppLanguage) -> String {
        let code = effectiveLocaleCode(for: language)
        if code == "zh-CN" { return zh }
        if code == "en" { return en }
        let pack = loadPack(for: code)
        if let val = pack[en], !val.isEmpty {
            return val
        }
        return en
    }
}
