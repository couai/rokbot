import Foundation
import Testing
@testable import RokBotCore

@Suite("Round 33 Multi-Platform Updates")
struct R33MultiPlatformUpdatesTests {
    @Test("Parses iOS manifest with RBDELTA1 deltas and compares build/semver")
    func parsesIosManifestAndCompares() throws {
        let json = try JSONValue.decode(Data("""
        {
          "ok": true,
          "schema": "rokbot-ios-native-update/v1",
          "platform": "ios",
          "bundleId": "dev.rokbot.app",
          "versionName": "0.1.35",
          "versionCode": 35,
          "teamId": "33R6USA42W",
          "provisioned": false,
          "sha256": "\(String(repeating: "a", count: 64))",
          "size": 8123456,
          "ipaUrl": "https://updates.rokbot.cosfoc.com/latest/RokBot-ios-latest.ipa",
          "otaManifestUrl": "https://updates.rokbot.cosfoc.com/ios/manifest.plist",
          "releaseNotes": "Incremental iOS update",
          "deltas": [
            {
              "format": "RBDELTA1",
              "fromVersionName": "0.1.34",
              "fromVersionCode": 34,
              "fromApkSha256": "\(String(repeating: "b", count: 64))",
              "sha256": "\(String(repeating: "c", count: 64))",
              "size": 912345,
              "url": "https://updates.rokbot.cosfoc.com/releases/ios/v0.1.35/deltas/test.rbdelta"
            }
          ]
        }
        """.utf8))

        let manifest = try #require(AppUpdateManifest(json: json, defaultPlatform: "ios"))
        #expect(manifest.platform == "ios")
        #expect(manifest.versionName == "0.1.35")
        #expect(manifest.versionCode == 35)
        #expect(manifest.teamId == "33R6USA42W")
        #expect(manifest.deltas.count == 1)
        #expect(manifest.isNewerThan(currentVersion: "0.1.34", currentBuild: 34) == true)
        #expect(manifest.isNewerThan(currentVersion: "0.1.35", currentBuild: 35) == false)
    }

    @Test("Parses rokbot://updates deep link to updates settings anchor")
    func parsesUpdatesDeepLink() throws {
        let link1 = try #require(URL(string: "rokbot://updates"))
        let link2 = try #require(URL(string: "rokbot://settings/updates"))
        #expect(RokBotDeepLink.parse(link1) == .settings(anchor: "updates", agentId: nil))
        #expect(RokBotDeepLink.parse(link2) == .settings(anchor: "updates", agentId: nil))
    }

    @Test("AgentSummary decodes string, numeric, and null avatarVersion")
    func agentSummaryDecodesFlexibleAvatarVersion() throws {
        let strJson = try JSONValue.decode(Data(#"{"id":"ikun","name":"ikun 总管","avatarVersion":"v1"}"#.utf8))
        let numJson = try JSONValue.decode(Data(#"{"id":"num","name":"Numeric","avatarVersion":42}"#.utf8))
        let nullJson = try JSONValue.decode(Data(#"{"id":"plain","name":"Plain","avatarVersion":null}"#.utf8))

        let strAgent = try #require(AgentSummary(json: strJson))
        let numAgent = try #require(AgentSummary(json: numJson))
        let nullAgent = try #require(AgentSummary(json: nullJson))

        #expect(strAgent.avatarVersion == "v1")
        #expect(numAgent.avatarVersion == "42")
        #expect(nullAgent.avatarVersion == nil)
    }

    @Test("Resolves localized release notes across zh-CN, zh-TW, en, ja, and legacy fallback")
    func resolvesLocalizedReleaseNotes() throws {
        let json = try JSONValue.decode(Data("""
        {
          "ok": true,
          "platform": "ios",
          "versionName": "0.2.0",
          "versionCode": 57,
          "releaseNotes": "English update summary",
          "releaseNotesZh": "简体中文更新说明",
          "releaseNotesEn": "English update summary",
          "releaseNotesByLocale": {
            "zh-CN": "简体中文更新说明",
            "en": "English update summary",
            "ja": "日本語の更新内容",
            "pt": "Notas em PT"
          }
        }
        """.utf8))

        let manifest = try #require(AppUpdateManifest(json: json, defaultPlatform: "ios"))
        #expect(manifest.localizedReleaseNotes(localeCode: "zh-CN") == "简体中文更新说明")
        #expect(manifest.localizedReleaseNotes(localeCode: "zh-TW") == "简体中文更新说明")
        #expect(manifest.localizedReleaseNotes(localeCode: "en") == "English update summary")
        #expect(manifest.localizedReleaseNotes(localeCode: "ja-JP") == "日本語の更新内容")
        #expect(manifest.localizedReleaseNotes(localeCode: "pt-PT") == "Notas em PT")
        #expect(manifest.localizedReleaseNotes(localeCode: "fr-FR") == "English update summary")

        let legacy = AppUpdateManifest(platform: "ios", versionName: "0.2.0", releaseNotes: "Legacy only")
        #expect(legacy.localizedReleaseNotes(localeCode: "zh-CN") == "Legacy only")

        let zhOnly = AppUpdateManifest(platform: "ios", versionName: "0.2.0", releaseNotesZh: "只有中文")
        #expect(zhOnly.localizedReleaseNotes(localeCode: "en") == "只有中文")
    }
}
