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
            "xai"
        )
        XCTAssertEqual(
            HostModelPickerCore.resolveProfileBrandKey(model: "tencent/hy4.1-flash", profileName: "Tencent", providerName: "默认服务"),
            "hunyuan"
        )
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
