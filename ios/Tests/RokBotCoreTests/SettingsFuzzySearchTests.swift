import Testing
@testable import RokBotCore

@Suite("Settings Fuzzy Search Tests")
struct SettingsFuzzySearchTests {
    @Test("HomeSearchFilter includes settings tab")
    func filterContainsSettings() {
        #expect(HomeSearchFilter.allCases.contains(.settings))
        #expect(!HomeSearchFilter.settings.label.isEmpty)
    }

    @Test("Fuzzy scoring handles typos, acronyms, CJK subsequences, and noise rejection")
    func fuzzyScoringBasics() {
        #expect(SearchScoring.fuzzyScoreTerm("Time zone", term: "timezone") > 0)
        #expect(SearchScoring.fuzzyScoreTerm("Time Zone", term: "tz") > 0)
        #expect(SearchScoring.fuzzyScoreTerm("Notification", term: "notfication") > 0)
        #expect(SearchScoring.fuzzyScoreTerm("Theme", term: "tehme") > 0)
        #expect(SearchScoring.fuzzyScoreTerm("开启流式回答", term: "流回答") > 0)
        #expect(SearchScoring.fuzzyScoreTerm("免打扰时段", term: "免打时") > 0)
        #expect(SearchScoring.fuzzyScoreTerm("自动审查", term: "自审查") > 0)
        #expect(SearchScoring.fuzzyScoreTerm("Appearance", term: "zzz-no-hit") == 0)
        #expect(SearchScoring.damerauLevenshtein("tehme", "theme", maxDist: 1) == 1)
    }

    @Test("findFuzzyHighlightSpans extracts merged exact and subsequence spans")
    func highlightSpans() {
        let exact = SearchScoring.findFuzzyHighlightSpans(in: "Time zone", query: "zone")
        #expect(exact == [SearchHighlightSpan(start: 5, end: 8)])

        let sub = SearchScoring.findFuzzyHighlightSpans(in: "开启流式回答", query: "流回答")
        #expect(sub == [SearchHighlightSpan(start: 2, end: 2), SearchHighlightSpan(start: 4, end: 5)])

        #expect(SearchScoring.findFuzzyHighlightSpans(in: "Appearance", query: "zzz").isEmpty)
    }

    @Test("rankSettings matches pinyin, English typos, and enforces admin gating")
    func rankSettingsAndGating() {
        let zhTheme = SearchScoring.rankSettings(query: "zhuti", isAdmin: true, isZh: true)
        #expect(zhTheme.contains { $0.id == "appearance" })

        let tz = SearchScoring.rankSettings(query: "tmzn", isAdmin: false, isZh: false)
        #expect(tz.contains { $0.id == "timezone" })

        let stream = SearchScoring.rankSettings(query: "streming", isAdmin: false, isZh: false)
        #expect(stream.contains { $0.id == "suggestions" })

        let cjk = SearchScoring.rankSettings(query: "自审查", isAdmin: true, isZh: true)
        #expect(cjk.contains { $0.id == "autoReview" })

        // Admin-only items hidden from non-admin users
        let memberAll = SearchScoring.rankSettings(query: "", isAdmin: false, isZh: true)
        #expect(!memberAll.contains { $0.id == "models" })
        #expect(!memberAll.contains { $0.id == "autoReview" })
        #expect(!memberAll.contains { $0.id == "plugins" })
        #expect(!memberAll.contains { $0.id == "connectors" })
        #expect(!memberAll.contains { $0.id == "migrate" })
        #expect(memberAll.contains { $0.id == "appearance" })
        #expect(memberAll.contains { $0.id == "timezone" })

        let adminAll = SearchScoring.rankSettings(query: "", isAdmin: true, isZh: true)
        #expect(adminAll.contains { $0.id == "models" })
        #expect(adminAll.contains { $0.id == "autoReview" })

        // Negative noise test
        #expect(SearchScoring.rankSettings(query: "zzz-no-hit-xyz", isAdmin: true, isZh: true).isEmpty)

        // Widget style settings searchable in Chinese and English
        let widgetZh = SearchScoring.rankSettings(query: "小卡片", isAdmin: false, isZh: true)
        #expect(widgetZh.contains { $0.id == "appearance.widgetStyle" && $0.destination == .widgetStyle })
        let widgetEn = SearchScoring.rankSettings(query: "widget", isAdmin: false, isZh: false)
        #expect(widgetEn.contains { $0.id == "appearance.widgetStyle" && $0.destination == .widgetStyle })
    }
}
