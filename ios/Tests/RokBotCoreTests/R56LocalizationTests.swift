import Foundation
import Testing
@testable import RokBotCore

@Suite("R56 38-Locale Localization")
struct R56LocalizationTests {
    @Test("Supports all 38 RokBot locales with RTL metadata")
    func supportsAll38Locales() {
        #expect(AppLanguage.supportedLanguages.count == 38)
        #expect(AppLanguage.ar.isRTL)
        #expect(AppLanguage.he.isRTL)
        #expect(AppLanguage.ur.isRTL)
        #expect(!AppLanguage.en.isRTL)
        #expect(!AppLanguage.zhCN.isRTL)
        #expect(!AppLanguage.ja.isRTL)
    }

    @Test("Decodes legacy zh and regional aliases")
    func decodesLegacyAliases() throws {
        let decoded = try JSONDecoder().decode(AppLanguage.self, from: Data("\"zh\"".utf8))
        #expect(decoded == .zhCN)
        #expect(AppLanguage.fromCode("zh-HK") == .zhTW)
        #expect(AppLanguage.fromCode("pt-BR") == .pt)
        #expect(AppLanguage.fromCode("pt-PT") == .ptPT)
        #expect(AppLanguage.fromCode("no") == .nb)
        #expect(AppLanguage.fromCode("iw") == .he)
        #expect(AppLanguage.fromCode("in") == .id)
    }

    @Test("Loads bundled translations for ja, zh-TW, and ar")
    func loadsBundledPacks() {
        #expect(L10n.t("设置", "Settings", language: .zhCN) == "设置")
        #expect(L10n.t("设置", "Settings", language: .en) == "Settings")

        for target in [AppLanguage.ja, AppLanguage.zhTW, AppLanguage.ar] {
            let val = L10n.t("设置", "Settings", language: target)
            #expect(!val.isEmpty)
            #expect(val != "Settings")
        }
    }

    @Test("PersistenceStore round-trips all locales")
    func persistenceStoreLanguageRoundTrip() async throws {
        let store = try PersistenceStore(databaseURL: nil)
        for lang in [AppLanguage.ja, .zhTW, .zhCN, .ar, .ptPT, .system] {
            try await store.saveLanguage(lang)
            let loaded = await store.loadLanguage()
            #expect(loaded == lang)
        }
        // Legacy "zh" decodes cleanly via AppLanguage.fromCode
        #expect(AppLanguage.fromCode("zh") == .zhCN)
        #expect(AppLanguage.fromCode("zh-HK") == .zhTW)
    }

    @Test("AppSessionViewModel setLanguage survives bootstrap without reverting to system")
    @MainActor
    func setLanguageSurvivesBootstrap() async throws {
        let prevLang = L10n.language
        defer { L10n.language = prevLang }
        let store = try PersistenceStore(databaseURL: nil)
        let session = AppSessionViewModel(store: store)
        session.setLanguage(.ja)
        await session.bootstrap()
        #expect(session.language == .ja)
        #expect(session.effectiveLocaleCode == "ja")
    }

    @Test("Newly distributed mobile Settings keys resolve in ja, zh-TW, ko, and ar")
    func newlyDistributedMobileKeys() {
        let pairs: [(String, String)] = [
            ("偏好设置", "Preferences"),
            ("外观与交互", "Appearance & Interaction"),
            ("语言", "Language"),
            ("设置", "Settings"),
        ]
        for target in [AppLanguage.ja, .zhTW, .ko, .ar] {
            for (zh, en) in pairs {
                let translated = L10n.t(zh, en, language: target)
                #expect(!translated.isEmpty)
                #expect(translated != en)
            }
        }
    }
}
