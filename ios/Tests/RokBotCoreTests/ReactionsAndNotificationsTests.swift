import Foundation
import Testing
@testable import RokBotCore

@Suite("Transcript reactions & feedback")
struct TranscriptReactionTests {
    private func entry(_ extra: [String: JSONValue] = [:]) -> TranscriptEntry {
        var obj: [String: JSONValue] = [
            "kind": "message", "id": "m1", "role": "assistant", "content": "hello", "timestampMs": 1_000,
        ]
        for (k, v) in extra { obj[k] = v }
        return TranscriptNormaliser.normalise(.object(obj))!
    }

    @Test("Parses reactions map and feedback from the wire entry")
    func parsesReactionsAndFeedback() {
        let e = entry([
            "reactions": ["👍": ["u1", "u2"], "❤️": ["u1"], "🔥": []],
            "feedback": "up",
        ])
        #expect(e.reactions["👍"] == ["u1", "u2"])
        #expect(e.reactions["❤️"] == ["u1"])
        #expect(e.reactions["🔥"] == nil) // empty buckets dropped
        #expect(e.feedback == "up")
        #expect(e.reactionSummaries.map(\.emoji) == ["👍", "❤️"])
        #expect(e.reactionSummaries.first?.count == 2)
    }

    @Test("Missing or malformed reactions degrade to empty")
    func tolerantParsing() {
        #expect(entry().reactions.isEmpty)
        #expect(entry().feedback == nil)
        #expect(entry(["reactions": "nope"]).reactions.isEmpty)
        // Bare counts are tolerated.
        #expect(entry(["reactions": ["👍": 2]]).reactions["👍"]?.count == 2)
    }

    @Test("Optimistic toggle adds then removes the reactor and keeps raw in sync")
    func togglingReaction() {
        let base = entry(["reactions": ["👍": ["u2"]]])
        let added = base.togglingReaction("👍", reactor: "me")
        #expect(Set(added.reactions["👍"] ?? []) == ["u2", "me"])
        #expect(added.reactionSummaries.first?.includes("me") == true)
        #expect(added.raw["reactions"]?["👍"]?.array?.count == 2)

        let removed = added.togglingReaction("👍", reactor: "me")
        #expect(removed.reactions["👍"] == ["u2"])

        let fresh = base.togglingReaction("🔥", reactor: "me")
        #expect(fresh.reactions["🔥"] == ["me"])
        let cleared = fresh.togglingReaction("🔥", reactor: "me")
        #expect(cleared.reactions["🔥"] == nil)
        #expect(cleared.raw["reactions"]?["🔥"] == nil)
    }

    @Test("Reactions survive Codable round-trip (tail cache)")
    func codableRoundTrip() throws {
        let e = entry(["reactions": ["😂": ["u9"]]])
        let data = try JSONEncoder().encode(e)
        let back = try JSONDecoder().decode(TranscriptEntry.self, from: data)
        #expect(back.reactions["😂"] == ["u9"])
    }

    @Test("Quick bar has the 7 canonical emoji and picker has 28")
    func emojiSets() {
        #expect(TranscriptEntry.quickReactions == ["👍", "❤️", "😂", "😮", "😢", "🔥", "👎"])
        #expect(TranscriptEntry.extendedReactions.count == 28)
        #expect(Set(TranscriptEntry.extendedReactions).count == 28)
        for e in TranscriptEntry.quickReactions {
            #expect(TranscriptEntry.extendedReactions.contains(e))
        }
    }
}

@Suite("Reaction, createAgent & notification wire encoding")
struct ReactionWireTests {
    private func makeClient(_ transport: MockTransport) -> RokBotHTTPClient {
        RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: String(repeating: "a", count: 32), transport: transport)
    }

    @Test("reactToMessage posts agentId, entryId and the emoji")
    func reactToMessageEncoding() async throws {
        let transport = MockTransport { _ in (200, [:], Data("null".utf8)) }
        let client = makeClient(transport)
        try await client.reactToMessage(agentId: "bot-1", entryId: "e9", emoji: "🔥")
        let req = try #require(transport.recordedRequests.last)
        #expect(req.httpMethod == "POST")
        #expect(req.url?.path == "/api/reactToMessage")
        let body = try JSONValue.decode(try #require(req.httpBody))
        #expect(body["agentId"]?.string == "bot-1")
        #expect(body["entryId"]?.string == "e9")
        #expect(body["reaction"]?.string == "🔥")
        #expect(body["emoji"]?.string == "🔥")
    }

    @Test("createAgent forwards avatarShape, avatarColor and avatarStyle")
    func createAgentAvatarFields() async throws {
        let transport = MockTransport { _ in
            (200, [:], Data(#"{"agent":{"id":"bot-new","name":"Echo","avatarShape":"heart","avatarColor":"violet","avatarStyle":"orb"}}"#.utf8))
        }
        let client = makeClient(transport)
        let created = try await client.createAgent(
            name: "Echo", title: "Helper", description: "Be nice",
            avatarShape: "heart", avatarColor: "violet", avatarStyle: "orb"
        )
        let body = try JSONValue.decode(try #require(transport.recordedRequests.last?.httpBody))
        #expect(body["name"]?.string == "Echo")
        #expect(body["avatarShape"]?.string == "heart")
        #expect(body["avatarColor"]?.string == "violet")
        #expect(body["avatarStyle"]?.string == "orb")
        #expect(created.id == "bot-new")
        #expect(created.avatarShape == "heart")
    }

    @Test("clearNotifications issues DELETE /notifications")
    func clearNotificationsRequest() async throws {
        let transport = MockTransport { _ in (200, [:], Data(#"{"ok":true}"#.utf8)) }
        let client = makeClient(transport)
        try await client.clearNotifications()
        let req = try #require(transport.recordedRequests.last)
        #expect(req.httpMethod == "DELETE")
        #expect(req.url?.path == "/notifications")
    }

    @Test("sendTestPush posts bypassForeground to /local/device/push/test")
    func testPushRequest() async throws {
        let transport = MockTransport { _ in (200, [:], Data(#"{"ok":true,"delivered":true}"#.utf8)) }
        let client = makeClient(transport)
        let res = try await client.sendTestPush(agentId: "bot-1")
        let req = try #require(transport.recordedRequests.last)
        #expect(req.httpMethod == "POST")
        #expect(req.url?.path == "/local/device/push/test")
        let body = try JSONValue.decode(try #require(req.httpBody))
        #expect(body["bypassForeground"]?.bool == true)
        #expect(body["agentId"]?.string == "bot-1")
        #expect(res["delivered"]?.bool == true)
    }

    @Test("HostSettings.notificationsMuted only when explicitly disabled")
    func mutedSemantics() {
        #expect(HostSettings(raw: ["notifications": ["isEnabled": false]]).notificationsMuted == true)
        #expect(HostSettings(raw: ["notifications": ["isEnabled": true]]).notificationsMuted == false)
        #expect(HostSettings(raw: .object([:])).notificationsMuted == false)
    }
}

// MARK: - Round 7 Core Contracts Tests

@Suite("Round 7 Search DTOs, Scoring & Home Controls")
struct Round7SearchAndHomeTests {
    @Test("Search DTOs decode BOTH matches+coverage+bots AND items fallback")
    func decodesSearchDTOs() throws {
        let agentsRaw = """
        {
          "bots": [{"agentId": "b1", "name": "Ops Bot", "isGroup": false}],
          "matches": [
            {
              "agentId": "b1",
              "agentName": "Ops Bot",
              "entryId": "e42",
              "seq": 42,
              "role": "assistant",
              "snippet": "Deploy completed",
              "matchStart": 0,
              "matchEnd": 6,
              "timestamp": 1734076000000
            }
          ],
          "coverage": { "kind": "resumable", "continuation": "cur-2" }
        }
        """
        let decodedAgents = try JSONDecoder().decode(SearchAgentsResponse.self, from: Data(agentsRaw.utf8)).normalized()
        #expect(decodedAgents.bots.count == 1)
        #expect(decodedAgents.bots[0].name == "Ops Bot")
        #expect(decodedAgents.resolvedMatches.count == 1)
        #expect(decodedAgents.items.count == 1)
        #expect(decodedAgents.resolvedMatches[0].role == "assistant")
        #expect(decodedAgents.resolvedMatches[0].seq == 42)
        #expect(decodedAgents.resolvedMatches[0].matchStart == 0)
        #expect(decodedAgents.resolvedMatches[0].matchEnd == 6)
        #expect(decodedAgents.resolvedMatches[0].effectiveTimestampMs == 1_734_076_000_000)
        #expect(decodedAgents.coverage?.kind == "resumable")
        #expect(decodedAgents.effectiveContinuation == "cur-2")

        let legacyAgents = try JSONDecoder().decode(
            SearchAgentsResponse.self,
            from: Data(#"{"items":[{"agentId":"b2","entryId":"e1","snippet":"hi","timestampMs":1234}]}"#.utf8)
        ).normalized()
        #expect(legacyAgents.resolvedMatches.count == 1)
        #expect(legacyAgents.matches[0].agentId == "b2")
        #expect(legacyAgents.matches[0].effectiveTimestampMs == 1234)

        let mediaRaw = """
        {
          "matches": [{"agentId":"b1","entryId":"m1","path":"/a.pdf","fileName":"a.pdf","mimeType":"application/pdf","kind":"file","timestampMs":5000}],
          "coverage": {"kind": "recent", "continuation": "m-cur"}
        }
        """
        let decodedMedia = try JSONDecoder().decode(SearchMediaResponse.self, from: Data(mediaRaw.utf8)).normalized()
        #expect(decodedMedia.resolvedMatches.count == 1)
        #expect(decodedMedia.items[0].fileName == "a.pdf")
        #expect(decodedMedia.effectiveContinuation == "m-cur")

        let convRaw = """
        {
          "matches": [{"entryId":"e9","seq":9,"role":"user","snippet":"hello world","matchStart":0,"matchEnd":5,"timestampMs":9999}],
          "isComplete": false,
          "nextBeforeSeq": 8
        }
        """
        let decodedConv = try JSONDecoder().decode(SearchConversationResponse.self, from: Data(convRaw.utf8)).normalized()
        #expect(decodedConv.resolvedMatches.count == 1)
        #expect(decodedConv.items[0].role == "user")
        #expect(decodedConv.items[0].seq == 9)
        #expect(decodedConv.isComplete == false)
        #expect(decodedConv.nextBeforeSeq == 8)
    }

    @Test("SearchScoring handles NFKD normalization, multi-term scoring, highlight spans, and direction titles")
    func searchScoringAndHighlights() {
        #expect(SearchScoring.normalize("  Café   OPS  ") == "cafe ops")
        #expect(SearchScoring.tokenize("Café   ops cafe") == ["cafe", "ops"])
        #expect(SearchScoring.score("Deploy Bot", terms: ["deploy", "bot"]) > 0)
        #expect(SearchScoring.score("Deploy Bot", terms: ["deploy", "missing"]) == 0)

        let spans = SearchScoring.findHighlightSpans(in: "Café deploy ready", query: "cafe ready")
        #expect(spans.count == 2)
        #expect(spans[0] == SearchHighlightSpan(start: 0, end: 3))
        #expect(spans[1] == SearchHighlightSpan(start: 12, end: 16))

        let bot = AgentSummary(id: "b1", name: "Ops Bot")
        let group = AgentSummary(id: "g1", name: "Core Team", isGroup: true)
        let userHit = SearchAgentHit(agentId: "b1", entryId: "e1", snippet: "status", role: "user")
        let botHit = SearchAgentHit(agentId: "b1", entryId: "e2", snippet: "ok", role: "assistant")
        let groupUserHit = SearchAgentHit(agentId: "g1", entryId: "e3", snippet: "hi", role: "user")
        let groupBotHit = SearchAgentHit(agentId: "g1", entryId: "e4", snippet: "hello", role: "assistant")

        #expect(SearchScoring.formatMessageHitTitle(hit: userHit, agent: bot, isZh: false) == "You to Ops Bot")
        #expect(SearchScoring.formatMessageHitTitle(hit: botHit, agent: bot, isZh: false) == "Ops Bot to you")
        #expect(SearchScoring.formatMessageHitTitle(hit: groupUserHit, agent: group, isZh: false) == "You in Core Team")
        #expect(SearchScoring.formatMessageHitTitle(hit: groupBotHit, agent: group, isZh: false) == "In Core Team")
    }

    @Test("HomeViewModel supports unreadFilter, optimistic collapsedSectionIds, Move up/down, and 32-char section titles")
    @MainActor
    func homeUnreadFilterAndSectionReordering() async throws {
        let transport = MockTransport { req in
            if req.url?.path == "/api/setHostSettings", let body = req.httpBody {
                return (200, [:], body)
            }
            return (200, [:], Data("{}".utf8))
        }
        let client = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: String(repeating: "a", count: 32), transport: transport)
        let store = try PersistenceStore(databaseURL: nil)
        let suiteName = "rokbot.test.r7home.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let vm = HomeViewModel(http: client, store: store, userDefaults: defaults)
        let a1 = AgentSummary(id: "a1", name: "PendingBot", pendingAction: PendingAction(kind: .approval, since: 100, entryId: "e1"))
        let a2 = AgentSummary(id: "a2", name: "UnreadBot", hasUnread: true, unreadCount: 3)
        let a3 = AgentSummary(id: "a3", name: "ReadBot", lastMessageAt: 50, lastViewedAt: 100)
        vm.replaceRoster([a1, a2, a3])

        vm.setUnreadFilter(.attention)
        #expect(vm.flatAgents.map(\.id) == ["a1"])
        vm.setUnreadFilter(.unread)
        #expect(Set(vm.flatAgents.map(\.id)) == ["a1", "a2"])
        vm.setUnreadFilter(.all)
        #expect(vm.flatAgents.count == 3)

        // 32-char single-line normalization & zero folder icon metadata
        let longRaw = "  Team\n\tEngineering   Operations   Exceeding Limit  "
        try await vm.createSidebarSection(name: longRaw, agentIds: ["a1"])
        try await vm.createSidebarSection(name: "Second", agentIds: ["a2"])
        #expect(vm.settings.sidebarSections.count == 2)
        let firstSec = vm.settings.sidebarSections[0]
        #expect(firstSec.displayTitle.count <= 32)
        #expect(!firstSec.displayTitle.contains("\n"))
        #expect(!firstSec.displayTitle.contains("  "))

        let secondSec = vm.settings.sidebarSections[1]
        #expect(vm.canMoveSectionUp(id: firstSec.id) == false)
        #expect(vm.canMoveSectionDown(id: firstSec.id) == true)
        #expect(vm.canMoveSectionUp(id: secondSec.id) == true)

        try await vm.moveSidebarSectionUp(id: secondSec.id)
        #expect(vm.settings.sidebarSections.map(\.id) == [secondSec.id, firstSec.id])

        try await vm.moveSidebarSectionDown(id: secondSec.id)
        #expect(vm.settings.sidebarSections.map(\.id) == [firstSec.id, secondSec.id])

        // Optimistic collapsedSectionIds toggle
        vm.toggleCollapsedSectionId(firstSec.id)
        #expect(vm.collapsedSectionIds.contains(firstSec.id))
        vm.toggleCollapsedSectionId(firstSec.id)
        #expect(!vm.collapsedSectionIds.contains(firstSec.id))
    }
}

@Suite("Round 7 Shapes, Colors, BotHueTokens, Avatar Generate & Haptics")
struct Round7AvatarAndHapticsTests {
    @Test("20 canonical organic shapes + legacy aliases + orb #1 default")
    func fourteenShapesAndAliases() {
        #expect(BotAvatarStyle.defaultStyle == .orb)
        #expect(RokBotAvatarShapeCatalog.canonicalShapeIds.count == 21)
        #expect(RokBotAvatarShapeCatalog.svgPaths.count == 21)
        for id in RokBotAvatarShapeCatalog.canonicalShapeIds {
            #expect(RokBotAvatarShapeCatalog.normalizeShapeKey(id) == id)
            #expect(RokBotAvatarShapeCatalog.svgPaths[id]?.isEmpty == false)
        }
        #expect(RokBotAvatarShapeCatalog.normalizeShapeKey("circle") == "blob")
        #expect(RokBotAvatarShapeCatalog.normalizeShapeKey("squircle") == "squircle")
        #expect(RokBotAvatarShapeCatalog.normalizeShapeKey("pebble") == "pebble")
        #expect(RokBotAvatarShapeCatalog.normalizeShapeKey("rounded") == "tile")
        #expect(RokBotAvatarShapeCatalog.normalizeShapeKey("hexagon") == "hex")
        #expect(RokBotAvatarShapeCatalog.normalizeShapeKey("octagon") == "hex")
        for added in ["squircle", "pebble", "shield", "gem", "dome", "leaf", "egg"] {
            #expect(RokBotAvatarShapeCatalog.svgPaths[added]?.isEmpty == false)
        }
    }

    @Test("12 canonical named colors + Tailwind hex compatibility + 10-hue BotHueTokens + crop math")
    func twelveColorsAndBotHues() {
        #expect(AvatarHelpers.allPalette.count == 12)
        let expectedColors = ["black", "brown", "red", "vermilion", "orange", "yellow", "green", "teal", "blue", "purple", "pink", "gray"]
        #expect(AvatarHelpers.canonicalColorIds == expectedColors)

        // Tailwind hex compatibility
        #expect(AvatarHelpers.canonicalColorId("#3B82F6") == "blue")
        #expect(AvatarHelpers.canonicalColorId("#1084FE") == "blue")
        #expect(AvatarHelpers.canonicalColorId("#8B5CF6") == "purple")
        #expect(AvatarHelpers.canonicalColorId("violet") == "purple")
        #expect(AvatarHelpers.canonicalColorId("#EC4899") == "pink")
        #expect(AvatarHelpers.canonicalColorId("magenta") == "pink")
        #expect(AvatarHelpers.canonicalColorId("#F97316") == "vermilion")
        #expect(AvatarHelpers.canonicalColorId("#F59E0B") == "orange")
        #expect(AvatarHelpers.canonicalColorId("#10B981") == "green")
        #expect(AvatarHelpers.canonicalColorId("#06B6D4") == "teal")
        #expect(AvatarHelpers.canonicalColorId("cyan") == "teal")
        #expect(AvatarHelpers.canonicalColorId("#EF4444") == "red")
        #expect(AvatarHelpers.canonicalColorId("#EAB308") == "yellow")
        #expect(AvatarHelpers.canonicalColorId("#6B7280") == "gray")

        // 10-hue BotHueTokens
        #expect(BotHueTokens.lightPalette.count == 10)
        #expect(BotHueTokens.darkPalette.count == 10)
        #expect(BotHueTokens.resolveHueId("violet") == "purple")
        #expect(BotHueTokens.resolveHueId("#3B82F6") == "blue")
        #expect(BotHueTokens.resolveHueId("teal") == "cyan")
        #expect(BotHueTokens.resolveHueId("pink") == "magenta")
        #expect(BotHueTokens.resolveHueId("vermilion") == "red")

        // Circular crop geometry math
        let bounds = AvatarCropMath.computeSourceCropBounds(
            imageWidth: 1000,
            imageHeight: 500,
            zoom: 1.0,
            offsetX: 0,
            offsetY: 0,
            viewportSize: 272
        )
        #expect(bounds.width == 500)
        #expect(bounds.height == 500)
        #expect(bounds.left == 250)
        #expect(bounds.top == 0)
    }

    @Test("generateAvatar sends subject+prompt+aspectRatio=1:1 with 200s timeout and parses success/error shapes")
    func generateAvatarContract() async throws {
        let transport = MockTransport { _ in
            (200, [:], Data(#"{"success":{"imageData":"QUJD","mimeType":"image/png"}}"#.utf8))
        }
        let client = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: String(repeating: "a", count: 32), transport: transport)
        let resp = try await client.generateAvatarResponse(prompt: "  cyber cat  ", agentId: "bot-1")
        #expect(resp.resolvedImageBase64 == "QUJD")
        #expect(resp.resolvedMimeType == "image/png")
        let req = try #require(transport.recordedRequests.last)
        #expect(req.timeoutInterval == 200)
        let body = try JSONValue.decode(try #require(req.httpBody))
        #expect(body["subject"]?.string == "cyber cat")
        #expect(body["prompt"]?.string == "cyber cat")
        #expect(body["aspectRatio"]?.string == "1:1")
        #expect(body["agentId"]?.string == "bot-1")

        let structuredErr = try JSONDecoder().decode(
            AvatarGenerateResponse.self,
            from: Data(#"{"error":{"error":"Model restricted","modelRestricted":true,"providerStatusCode":403}}"#.utf8)
        )
        #expect(structuredErr.isModelRestricted == true)
        #expect(structuredErr.errorMessage == "Model restricted")
        #expect(structuredErr.parsedError?.providerStatusCode == 403)

        let dataUrlResp = try JSONDecoder().decode(
            AvatarGenerateResponse.self,
            from: Data(#"{"dataUrl":"data:image/webp;base64,UklGRg=="}"#.utf8)
        ).normalized()
        #expect(dataUrlResp.resolvedImageBase64 == "UklGRg==")
        #expect(dataUrlResp.resolvedMimeType == "image/webp")
    }

    @Test("RokBotHaptics strictly respects hapticsEnabled gating")
    @MainActor
    func hapticsGating() {
        let suiteName = "rokbot.test.haptics.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let previousDefaults = RokBotHaptics.defaults
        RokBotHaptics.defaults = defaults
        defer {
            RokBotHaptics.defaults = previousDefaults
            defaults.removePersistentDomain(forName: suiteName)
        }

        RokBotHaptics.resetDiagnostics()
        #expect(RokBotHaptics.isEnabled == true)
        RokBotHaptics.switchToggle()
        #expect(RokBotHaptics.triggerCount == 1)
        #expect(RokBotHaptics.lastTriggeredPreset == .tick)

        RokBotHaptics.isEnabled = false
        RokBotHaptics.heavyClick()
        RokBotHaptics.confirm()
        RokBotHaptics.reject()
        #expect(RokBotHaptics.triggerCount == 1)
        #expect(RokBotHaptics.lastTriggeredPreset == .tick)

        RokBotHaptics.isEnabled = true
        RokBotHaptics.confirm()
        #expect(RokBotHaptics.triggerCount == 2)
        #expect(RokBotHaptics.lastTriggeredPreset == .confirm)
    }
}

@Suite("Round 7 Voice Call, Receipts & ISO/Numeric SuggestionSettings")
struct Round7VoiceAndSettingsTests {
    @Test("VoiceCallReceipt normalizes voice-call and send-message voice-call-receipt and marks non-deletable")
    func voiceCallReceiptNormalisation() {
        let vcJson: JSONValue = [
            "kind": "voice-call",
            "id": "vc-1",
            "seq": 10,
            "timestampMs": 5000,
            "call": [
                "callId": "call-abc",
                "durationMs": 134_000,
                "startedAtMs": 5000,
                "endedAtMs": 139_000,
                "ending": "hung-up",
                "description": "Release review",
                "turns": [
                    ["id": "t1", "speaker": "user", "text": "Ready to ship?", "atMs": 6000],
                    ["id": "t2", "speaker": "assistant", "text": "All tests green.", "atMs": 9000],
                ],
            ],
        ]
        let entry1 = TranscriptNormaliser.normalise(vcJson)!
        #expect(entry1.kind == "voice-call")
        #expect(entry1.voiceCallReceipt?.callId == "call-abc")
        #expect(entry1.voiceCallReceipt?.durationMs == 134_000)
        #expect(entry1.voiceCallReceipt?.turns.count == 2)
        #expect(entry1.voiceCallReceipt?.summary == "Release review")
        #expect(TranscriptNormaliser.isDeletable(entry1) == false)

        let sendReceiptJson: JSONValue = [
            "kind": "send-message",
            "id": "vc-2",
            "seq": 11,
            "timestampMs": 10_000,
            "message": [
                "type": "voice-call-receipt",
                "callId": "call-xyz",
                "durationMs": 45_000,
                "summary": "Quick sync",
                "turns": [
                    ["speaker": "user", "text": "Status?", "timestampMs": 10_100],
                ],
            ],
        ]
        let entry2 = TranscriptNormaliser.normalise(sendReceiptJson)!
        #expect(entry2.kind == "voice-call")
        #expect(entry2.voiceCallReceipt?.callId == "call-xyz")
        #expect(entry2.voiceCallReceipt?.turns.count == 1)
        #expect(TranscriptNormaliser.isDeletable(entry2) == false)
    }

    @Test("Voice options, preference wire key id + applied, session voice, and replay endpoint")
    func voiceWireContracts() async throws {
        let opts = try JSONDecoder().decode(
            VoiceOptionsResponse.self,
            from: Data(#"{"enabled":true,"automatic":true,"voices":[{"id":"alloy","name":"Alloy"}],"speed":{"min":0.5,"max":2.0,"default":1.0}}"#.utf8)
        )
        #expect(opts.automatic == true)
        #expect(opts.voices.count == 1)
        #expect(opts.speed.min == 0.5)
        #expect(opts.speed.max == 2.0)

        let transport = MockTransport { req in
            switch req.url?.path {
            case "/local/voice/preference":
                return (200, [:], Data(#"{"ok":true,"applied":true}"#.utf8))
            case "/local/voice/session":
                return (200, [:], Data(#"{"clientSecret":"sec","websocketUrl":"wss://x.test","model":"m"}"#.utf8))
            case "/local/voice/replay":
                return (200, [:], Data(#"{"ok":true,"audioBase64":"UklGRg==","mimeType":"audio/wav","cache":"hit"}"#.utf8))
            case "/local/account/password":
                return (200, [:], Data(#"{"ok":true,"revokedDevicesCount":2}"#.utf8))
            default:
                return (200, [:], Data(#"{"ok":true}"#.utf8))
            }
        }
        let client = RokBotHTTPClient(baseURL: URL(string: "http://127.0.0.1:18990"), token: String(repeating: "a", count: 32), transport: transport)

        let prefResp = try await client.setVoicePreference(agentId: "bot-1", voiceId: "alloy", speed: 1.25)
        #expect(prefResp.applied == true)
        let prefBody = try JSONValue.decode(try #require(transport.recordedRequests.last?.httpBody))
        #expect(prefBody["voice"]?["id"]?.string == "alloy")
        #expect(prefBody["voice"]?["voiceId"] == nil)

        _ = try await client.createVoiceSession(agentId: "bot-1", voiceId: "alloy", speed: 1.25)
        let sessBody = try JSONValue.decode(try #require(transport.recordedRequests.last?.httpBody))
        #expect(sessBody["audioProcessing"]?.string == "native-aec-v1")
        #expect(sessBody["voice"]?["id"]?.string == "alloy")
        #expect(sessBody["voice"]?["speed"]?.double == 1.25)

        let replay = try await client.replayVoiceTurn(agentId: "bot-1", speaker: "assistant", text: "Hello", voiceId: "alloy", speed: 1.0)
        #expect(replay.resolvedAudioBase64 == "UklGRg==")
        #expect(replay.cache == "hit")

        let pwResp = try await client.changePassword(currentPassword: "old", newPassword: "new", revokeOtherDevices: true)
        #expect(pwResp.ok == true)
        #expect(pwResp.revokedDevicesCount == 2)
    }

    @Test("SuggestionSettings and QuickPhrasesResponse accept BOTH ISO-8601 String AND numeric epoch updatedAt")
    func flexibleUpdatedAtDecoding() throws {
        let numericRaw = """
        {
          "enabled": true,
          "aiEnabled": false,
          "completionEnabled": true,
          "learningEnabled": true,
          "localCompletionEnabled": false,
          "quickPhrases": [{"id": "p1", "text": "Summarize this"}],
          "updatedAt": 1734076000000
        }
        """
        let numericParsed = try JSONDecoder().decode(SuggestionSettings.self, from: Data(numericRaw.utf8))
        #expect(numericParsed.enabled == true)
        #expect(numericParsed.aiEnabled == false)
        #expect(numericParsed.localCompletionEnabled == false)
        #expect(numericParsed.quickPhrases.count == 1)
        #expect(numericParsed.updatedAt?.rawString == "1734076000000")
        #expect(numericParsed.updatedAt?.epochMs == 1_734_076_000_000)

        let isoRaw = """
        {
          "enabled": false,
          "quickPhrases": [{"id": "p2", "text": "Run checks"}],
          "updatedAt": "2026-12-13T09:20:24.071Z"
        }
        """
        let isoParsed = try JSONDecoder().decode(SuggestionSettings.self, from: Data(isoRaw.utf8))
        #expect(isoParsed.enabled == false)
        #expect(isoParsed.quickPhrases[0].text == "Run checks")
        #expect(isoParsed.updatedAt?.rawString == "2026-12-13T09:20:24.071Z")
        #expect((isoParsed.updatedAt?.epochMs ?? 0) > 1_700_000_000_000)

        let isoPhrases = try JSONDecoder().decode(
            QuickPhrasesResponse.self,
            from: Data(#"{"ok":true,"quickPhrases":[{"id":"p2","text":"Run checks"}],"updatedAt":"2026-12-13T09:20:24.071Z"}"#.utf8)
        )
        #expect(isoPhrases.ok == true)
        #expect(isoPhrases.quickPhrases.count == 1)
        #expect(isoPhrases.updatedAt?.rawString == "2026-12-13T09:20:24.071Z")

        let notif = try JSONDecoder().decode(
            NotificationSettings.self,
            from: Data(#"{"frequency":"mentions","sound":"ping-4-chime-a","playSound":false}"#.utf8)
        )
        #expect(notif.frequency == "mentions")
        #expect(notif.sound == "ping-4-chime-a")
        #expect(notif.playSound == false)
    }
}
