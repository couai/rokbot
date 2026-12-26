import Foundation
import XCTest
@testable import RokBotCore

final class HostModelPickerCoreTests: XCTestCase {
    func testFormatShortContext() {
        XCTAssertNil(HostModelPickerCore.formatShortContext(nil))
        XCTAssertNil(HostModelPickerCore.formatShortContext(0))
        XCTAssertEqual(HostModelPickerCore.formatShortContext(128_000), "128K")
        XCTAssertEqual(HostModelPickerCore.formatShortContext(500_000), "500K")
        XCTAssertEqual(HostModelPickerCore.formatShortContext(1_000_000), "1M")
        XCTAssertEqual(HostModelPickerCore.formatShortContext(1_048_576), "1.0M")
    }

    func testDisplayNameAndBrandResolutionUnderRelay() {
        XCTAssertEqual(
            HostModelPickerCore.displayModelName(profileName: "Qwen Portal · qwen3-coder", model: "qwen3-coder", providerName: "Qwen Portal"),
            "qwen3-coder"
        )
        XCTAssertEqual(
            HostModelPickerCore.resolveProfileBrandKey(model: "auto/deepseek-v4.1-flash", profileName: "ds", providerName: "默认服务"),
            "deepseek"
        )
        XCTAssertEqual(
            HostModelPickerCore.resolveProfileBrandKey(model: "auto/grok-4.7", profileName: "grok4.7", providerName: "默认服务"),
            "grok"
        )
        XCTAssertEqual(
            HostModelPickerCore.resolveModelBrandKey(name: "xAI", baseUrl: "https://api.x.ai/v1"),
            "xai"
        )
        XCTAssertEqual(
            HostModelPickerCore.resolveModelBrandKey(name: "claude-sonnet-4"),
            "claude"
        )
        XCTAssertEqual(
            HostModelPickerCore.resolveModelBrandKey(name: "Anthropic Direct"),
            "anthropic"
        )
        XCTAssertEqual(
            HostModelPickerCore.resolveModelBrandKey(name: "gemini-2.5-pro"),
            "gemini"
        )
        XCTAssertEqual(
            HostModelPickerCore.resolveModelBrandKey(name: "Google AI"),
            "google"
        )
        XCTAssertEqual(
            HostModelPickerCore.resolveModelBrandKey(name: "kimi-k2"),
            "kimi"
        )
        XCTAssertEqual(
            HostModelPickerCore.resolveModelBrandKey(name: "Moonshot AI"),
            "moonshot"
        )
        XCTAssertEqual(
            HostModelPickerCore.resolveModelBrandKey(name: "阿里云百炼", baseUrl: "https://dashscope.aliyuncs.com"),
            "bailian"
        )
        XCTAssertEqual(
            HostModelPickerCore.resolveModelBrandKey(name: "qwen3-coder-plus"),
            "qwen"
        )
        XCTAssertEqual(
            HostModelPickerCore.resolveProfileBrandKey(model: "tencent/hy4.1-flash", profileName: "Tencent", providerName: "默认服务"),
            "hunyuan"
        )
        XCTAssertEqual(
            HostModelPickerCore.resolveProfileBrandKey(model: "deepseek/deepseek-r1", profileName: "R1", providerName: "OpenRouter"),
            "deepseek"
        )
        XCTAssertEqual(
            HostModelPickerCore.resolveProfileBrandKey(model: "custom/unknown-model", profileName: "Unknown", providerName: "OpenRouter"),
            "openrouter"
        )
    }

    func testProviderGroupExpansionRules() {
        XCTAssertFalse(HostModelPickerCore.isProviderGroupExpanded(providerId: "prov-def", expandedProviderIds: [], scope: .all, searchQuery: ""))
        XCTAssertTrue(HostModelPickerCore.isProviderGroupExpanded(providerId: "prov-def", expandedProviderIds: ["prov-def"], scope: .all, searchQuery: ""))
        XCTAssertFalse(HostModelPickerCore.isProviderGroupExpanded(providerId: "prov-qwen", expandedProviderIds: ["prov-def"], scope: .all, searchQuery: ""))
        XCTAssertTrue(HostModelPickerCore.isProviderGroupExpanded(providerId: "prov-def", expandedProviderIds: [], scope: .all, searchQuery: "deepseek"))
        XCTAssertTrue(HostModelPickerCore.isProviderGroupExpanded(providerId: "prov-def", expandedProviderIds: [], scope: .favorites, searchQuery: ""))
        XCTAssertTrue(HostModelPickerCore.isProviderGroupExpanded(providerId: "prov-qwen", expandedProviderIds: [], scope: .provider("prov-qwen"), searchQuery: ""))
        XCTAssertFalse(HostModelPickerCore.isProviderGroupExpanded(providerId: "prov-def", expandedProviderIds: [], scope: .provider("prov-qwen"), searchQuery: ""))
    }

    func testFavoritesAndScopeFiltering() {
        let suiteName = "rokbot.test.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let fk = HostModelPickerCore.favoriteKey(providerId: "prov-def", model: "auto/grok-4.7")
        XCTAssertTrue(HostModelPickerCore.toggleFavorite(fk, defaults: defaults).contains(fk))
        XCTAssertTrue(HostModelPickerCore.loadFavorites(defaults: defaults).contains(fk))

        let providers = [
            HostModelProviderInfo(id: "prov-def", name: "默认服务"),
            HostModelProviderInfo(id: "prov-qwen", name: "Qwen Portal"),
        ]
        let profiles = [
            ModelSummaryProfile(id: "p-ds", name: "ds", providerId: "prov-def", providerName: "默认服务", model: "auto/deepseek-v4.1-flash"),
            ModelSummaryProfile(id: "p-grok", name: "grok4.7", providerId: "prov-def", providerName: "默认服务", model: "auto/grok-4.7"),
            ModelSummaryProfile(id: "p-qwen", name: "qwen3", providerId: "prov-qwen", providerName: "Qwen Portal", model: "qwen3-coder"),
        ]

        let favRes = HostModelPickerCore.buildGroups(
            profiles: profiles,
            providers: providers,
            scope: .favorites,
            favorites: HostModelPickerCore.loadFavorites(defaults: defaults)
        )
        XCTAssertEqual(favRes.groups.count, 1)
        XCTAssertEqual(favRes.groups.first?.profiles.map(\.id), ["p-grok"])

        XCTAssertTrue(HostModelPickerCore.shouldOfferCustomModel(query: "my/custom", exactMatch: false, canAddCustom: true))
        XCTAssertFalse(HostModelPickerCore.shouldOfferCustomModel(query: "auto/grok-4.7", exactMatch: true, canAddCustom: true))
    }
}
