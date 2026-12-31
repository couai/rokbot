import Foundation
import Testing
@testable import RokBotCore

@Suite("WidgetDeck")
struct WidgetDeckTests {
    @Test("Parses GET /local/widget/deck payload cleanly")
    func decodesHostWidgetDeckPayload() throws {
        let raw = """
        {
          "ok": true,
          "v": 1,
          "generatedAtMs": 1766700000000,
          "suggestedRefreshSec": 180,
          "context": "audio",
          "timeBucket": "morning",
          "desktopActive": true,
          "counts": { "total": 4, "attention": 1, "running": 1, "unread": 1 },
          "hero": {
            "agentId": "atlas",
            "name": "Atlas",
            "isGroup": false,
            "avatarShape": "cloud",
            "avatarColor": "blue",
            "tier": "attention",
            "statusKind": "pending",
            "reasonCode": "pending_approval",
            "reasonLabelZh": "待确认",
            "reasonLabelEn": "Needs approval",
            "preview": "请求允许执行命令",
            "score": 1030,
            "relevanceScore": 100,
            "unreadCount": 0,
            "lastActivityAtMs": 1766699990000,
            "voiceEnabled": true,
            "deepLink": "rokbot-local://agent/atlas?from=widget",
            "voiceDeepLink": "rokbot-local://agent/atlas?voice=1&from=widget"
          },
          "quickJump": [
            {
              "agentId": "pixel",
              "name": "Pixel",
              "isGroup": false,
              "avatarShape": "hex",
              "avatarColor": "purple",
              "tier": "running",
              "statusKind": "running",
              "reasonCode": "running",
              "reasonLabelZh": "进行中 2/4",
              "reasonLabelEn": "Running 2/4",
              "preview": "正在构建安装包",
              "score": 780,
              "relevanceScore": 85,
              "progress": { "done": 2, "total": 4, "currentStep": "正在构建安装包" },
              "unreadCount": 0,
              "lastActivityAtMs": 1766699980000,
              "voiceEnabled": true,
              "deepLink": "rokbot-local://agent/pixel?from=widget",
              "voiceDeepLink": "rokbot-local://agent/pixel?voice=1&from=widget"
            }
          ],
          "items": [
            {
              "agentId": "atlas",
              "name": "Atlas",
              "avatarShape": "cloud",
              "avatarColor": "blue",
              "tier": "attention",
              "statusKind": "pending",
              "reasonCode": "pending_approval",
              "reasonLabelZh": "待确认",
              "reasonLabelEn": "Needs approval",
              "preview": "请求允许执行命令",
              "score": 1030,
              "relevanceScore": 100,
              "deepLink": "rokbot-local://agent/atlas?from=widget"
            },
            {
              "agentId": "pixel",
              "name": "Pixel",
              "avatarShape": "hex",
              "avatarColor": "purple",
              "tier": "running",
              "statusKind": "running",
              "reasonCode": "running",
              "reasonLabelZh": "进行中 2/4",
              "reasonLabelEn": "Running 2/4",
              "preview": "正在构建安装包",
              "score": 780,
              "relevanceScore": 85,
              "deepLink": "rokbot-local://agent/pixel?from=widget"
            }
          ]
        }
        """
        let data = Data(raw.utf8)
        let json = try JSONDecoder().decode(JSONValue.self, from: data)
        let snapshot = try #require(WidgetDeckSnapshot(json: json))

        #expect(snapshot.isPaired == true)
        #expect(snapshot.suggestedRefreshSec == 180)
        #expect(snapshot.hero?.agentId == "atlas")
        #expect(snapshot.hero?.tier == .attention)
        #expect(snapshot.quickJump.count == 1)
        #expect(snapshot.quickJump.first?.progress?.done == 2)
        #expect(snapshot.quickJump.first?.progress?.total == 4)
    }

    @Test("Local builder ranks attention > running > unread > pinned and strips Markdown")
    func localBuilderRankingAndPreview() {
        let now = Date(timeIntervalSince1970: 1_766_700_000)
        let nowMs = now.timeIntervalSince1970 * 1000
        var pending = AgentSummary(
            id: "a-pending",
            name: "Atlas",
            lastMessageAt: nowMs - 10_000,
            pendingAction: PendingAction(kind: .approval, since: nowMs - 10_000, entryId: "e1")
        )
        pending.avatarShape = "cloud"
        pending.avatarColor = "blue"
        pending.lastMessagePreview = "**需要确认** `git push`"

        var running = AgentSummary(
            id: "a-running",
            name: "Pixel",
            isRunning: true,
            lastMessageAt: nowMs - 5_000
        )
        running.avatarShape = "hex"
        running.avatarColor = "purple"
        running.activeProgress = AgentActiveProgress(currentStep: "运行测试中", done: 3, total: 5)

        var unread = AgentSummary(
            id: "a-unread",
            name: "Nova",
            hasUnread: true,
            unreadCount: 2,
            lastMessageAt: nowMs - 20_000
        )
        unread.avatarColor = "green"
        unread.lastMessagePreview = "## 今日天气\n- 杭州有雨"

        var pinned = AgentSummary(
            id: "a-pinned",
            name: "Echo",
            lastMessageAt: nowMs - 30_000,
            lastViewedAt: nowMs
        )
        pinned.avatarColor = "pink"
        pinned.lastMessagePreview = "晚安"

        var hidden = AgentSummary(id: "a-hidden", name: "Hidden")
        hidden.isHiddenFromSidebar = true

        let snap = WidgetDeckLocalBuilder.build(
            agents: [pinned, hidden, unread, running, pending],
            pinnedIds: ["a-pinned"],
            isPaired: true,
            now: now
        )

        #expect(snap.hero?.agentId == "a-pending")
        #expect(snap.quickJump.map(\.agentId) == ["a-running", "a-unread", "a-pinned"])
        #expect(snap.items.contains(where: { $0.agentId == "a-hidden" }) == false)
        #expect(snap.hero?.preview == "需要确认 git push")
        #expect(snap.quickJump[0].reasonLabelZh == "进行中 3/5")
        #expect(snap.quickJump[1].preview == "今日天气 杭州有雨")
    }

    @Test("Deep link parses ?voice=1 into .agentVoice while preserving .agent")
    func parsesVoiceDeepLink() {
        let chat = RokBotDeepLink.parse(URL(string: "rokbot-local://agent/nova?from=widget")!)
        #expect(chat == .agent(id: "nova"))

        let voice = RokBotDeepLink.parse(URL(string: "rokbot-local://agent/nova?voice=1&from=widget")!)
        #expect(voice == .agentVoice(id: "nova"))

        let incoming = RokBotDeepLink.parse(URL(string: "rokbot-local://agent/nova?incomingCallId=inc-1")!)
        #expect(incoming == .incomingCall(agentId: "nova", callId: "inc-1", autoAccept: false))

        let accept = RokBotDeepLink.parse(URL(string: "rokbot-local://agent/nova?voice=1&incomingCallId=inc-1&callAction=accept")!)
        #expect(accept == .incomingCall(agentId: "nova", callId: "inc-1", autoAccept: false))
    }

    @Test("Shared store round-trips snapshot cleanly")
    func sharedStoreRoundTrip() {
        let suite = "dev.rokbot.tests.widgetdeck.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }

        let snap = WidgetDeckSnapshot(
            isPaired: true,
            counts: WidgetDeckCounts(total: 1, attention: 0, running: 0, unread: 1),
            items: [
                WidgetDeckItem(
                    agentId: "nova",
                    name: "Nova",
                    preview: "Hello",
                    deepLink: "rokbot-local://agent/nova?from=widget"
                ),
            ]
        )
        WidgetDeckSharedStore.save(snap, suiteName: suite)
        let loaded = WidgetDeckSharedStore.load(suiteName: suite)
        #expect(loaded == snap)

        WidgetDeckSharedStore.clear(suiteName: suite)
        #expect(WidgetDeckSharedStore.load(suiteName: suite) == nil)
    }

    @Test("Context detector recognizes external audio ports and propagates context")
    func detectsExternalAudioContext() {
        #expect(WidgetDeckContextDetector.resolveContext(outputPortRawValues: ["BluetoothA2DPOutput"]) == "audio")
        #expect(WidgetDeckContextDetector.resolveContext(outputPortRawValues: ["BluetoothHFP"]) == "audio")
        #expect(WidgetDeckContextDetector.resolveContext(outputPortRawValues: ["BluetoothLE"]) == "audio")
        #expect(WidgetDeckContextDetector.resolveContext(outputPortRawValues: ["Headphones"]) == "audio")
        #expect(WidgetDeckContextDetector.resolveContext(outputPortRawValues: ["CarAudio"]) == "audio")
        #expect(WidgetDeckContextDetector.resolveContext(outputPortRawValues: ["USBAudio"]) == "audio")

        #expect(WidgetDeckContextDetector.resolveContext(outputPortRawValues: ["BuiltInSpeaker"]) == "default")
        #expect(WidgetDeckContextDetector.resolveContext(outputPortRawValues: ["BuiltInReceiver"]) == "default")
        #expect(WidgetDeckContextDetector.resolveContext(outputPortRawValues: ["AirPlay"]) == "default")
        #expect(WidgetDeckContextDetector.resolveContext(outputPortRawValues: []) == "default")

        let snap = WidgetDeckLocalBuilder.build(
            agents: [AgentSummary(id: "echo", name: "Echo")],
            pinnedIds: [],
            isPaired: true,
            context: "audio"
        )
        #expect(snap.context == "audio")
    }

    @Test("Decodes extended AgentActiveProgress and WidgetDeckProgress fields")
    func decodesExtendedProgressFields() throws {
        let raw = """
        {
          "kind": "workers",
          "lane": "worker",
          "workerModel": "gemini-2.5-pro",
          "runningWorkers": 1,
          "runningJobs": 2,
          "pendingApprovals": 0,
          "planStatus": "awaiting_approval",
          "planTitle": "Ship v2",
          "goalStatus": "active",
          "goalRound": 3,
          "goalMaxRounds": 10,
          "touchedFilesCount": 4,
          "lastVerificationPassed": true,
          "liveStep": { "stepIndex": 5, "toolName": "box_exec", "detail": "pnpm test", "startedAtMs": 1766700000000 }
        }
        """
        let json = try JSONDecoder().decode(JSONValue.self, from: Data(raw.utf8))
        let ap = try #require(AgentActiveProgress(json: json))
        #expect(ap.kind == "workers")
        #expect(ap.lane == "worker")
        #expect(ap.workerModel == "gemini-2.5-pro")
        #expect(ap.runningWorkers == 1)
        #expect(ap.runningJobs == 2)
        #expect(ap.planStatus == "awaiting_approval")
        #expect(ap.goalRound == 3)
        #expect(ap.goalMaxRounds == 10)
        #expect(ap.touchedFilesCount == 4)
        #expect(ap.lastVerificationPassed == true)
        #expect(ap.liveStepIndex == 5)
        #expect(ap.liveStepToolName == "box_exec")
    }

    @Test("WidgetStyleConfig persists in shared store and resolves all palettes")
    func widgetStyleConfigAndPalette() {
        let suite = "dev.rokbot.tests.widgetstyle.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }

        #expect(WidgetDeckSharedStore.loadStyle(suiteName: suite) == .default)

        let custom = WidgetStyleConfig(
            surfaceStyle: .tinted,
            colorMode: .dark,
            density: .compact,
            showVoiceButton: false,
            showPreview: false,
            autoRotate: false
        )
        WidgetDeckSharedStore.saveStyle(custom, suiteName: suite)
        #expect(WidgetDeckSharedStore.loadStyle(suiteName: suite) == custom)

        let minLight = WidgetStylePalette.resolve(style: .default, heroColorKey: "blue", isSystemDark: false)
        #expect(minLight.isDark == false)
        #expect(minLight.cardBgHex == "#FFFFFF")

        let forcedDark = WidgetStylePalette.resolve(
            style: WidgetStyleConfig(surfaceStyle: .monochrome, colorMode: .dark),
            heroColorKey: "blue",
            isSystemDark: false
        )
        #expect(forcedDark.isDark == true)
        #expect(forcedDark.cardBgHex == "#0B0B0D")

        let forcedLight = WidgetStylePalette.resolve(
            style: WidgetStyleConfig(surfaceStyle: .monochrome, colorMode: .light),
            heroColorKey: "blue",
            isSystemDark: true
        )
        #expect(forcedLight.isDark == false)
        #expect(forcedLight.cardBgHex == "#F7F6F2")

        let tinted = WidgetStylePalette.resolve(
            style: WidgetStyleConfig(surfaceStyle: .tinted),
            heroColorKey: "purple",
            isSystemDark: false
        )
        #expect(tinted.cardBgHex != "#FFFFFF")
    }

    @Test("Sanitizes stale 42/42, goal rounds, and generic script labels & extracts user intent")
    func sanitizesStaleProgressAndExtractsTaskIntent() {
        #expect(TaskDescriptionFormatter.summarizeUserPromptForTask("你好") == nil)
        #expect(TaskDescriptionFormatter.summarizeUserPromptForTask("进度怎么样了？") == nil)
        #expect(TaskDescriptionFormatter.summarizeUserPromptForTask("[System: continue]") == nil)
        #expect(TaskDescriptionFormatter.summarizeUserPromptForTask("请帮我排查安卓重复权限并整理发布日志。") == "排查安卓重复权限并整理发布日志")

        let staleItem = WidgetDeckItem(
            agentId: "rokbot",
            name: "RokBot",
            tier: .running,
            statusKind: .running,
            reasonCode: "running",
            reasonLabelZh: "进行中 42/42",
            reasonLabelEn: "Running 42/42",
            preview: "运行脚本",
            progress: WidgetDeckProgress(done: 42, total: 42, open: 0, currentStep: "运行脚本"),
            deepLink: "rokbot-local://agent/rokbot"
        )
        #expect(staleItem.displayReason(isChinese: true) == "处理中")
        #expect(!staleItem.displayPreview(isChinese: true).contains("运行脚本"))
        #expect(!staleItem.compactStatusLabel(isChinese: true).contains("42/42"))

        let goalItem = WidgetDeckItem(
            agentId: "g1",
            name: "GoalBot",
            tier: .running,
            statusKind: .running,
            reasonCode: "running",
            reasonLabelZh: "目标 3/10",
            reasonLabelEn: "Goal 3/10",
            preview: "整理多端发布说明",
            progress: WidgetDeckProgress(done: 0, total: 0, goalRound: 3, goalMaxRounds: 10),
            deepLink: "rokbot-local://agent/g1"
        )
        #expect(goalItem.displayReason(isChinese: true) == "推进目标")
        #expect(goalItem.compactStatusLabel(isChinese: false) == "On goal")
    }

    @Test("Smart widget rotation keeps stable quickJump, pins single running Bot, and persists manual cycling")
    func smartRotationAndManualPersistence() {
        let suite = "dev.rokbot.tests.widgetrot.\(UUID().uuidString)"
        defer { UserDefaults(suiteName: suite)?.removePersistentDomain(forName: suite) }

        let singleRunning = WidgetDeckSnapshot(
            isPaired: true,
            items: [
                WidgetDeckItem(agentId: "r1", name: "Runner", tier: .running, statusKind: .running, deepLink: "rokbot-local://agent/r1"),
                WidgetDeckItem(agentId: "u1", name: "Unread", tier: .unread, statusKind: .unread, deepLink: "rokbot-local://agent/u1"),
                WidgetDeckItem(agentId: "f1", name: "Freq", tier: .frequent, statusKind: .idle, deepLink: "rokbot-local://agent/f1"),
            ]
        )
        let autoRot = singleRunning.withRotation(offset: 2, manual: false)
        #expect(autoRot.hero?.agentId == "r1")
        #expect(autoRot.rotationIndex == 0)
        #expect(autoRot.rotationTotal == 3)

        let manualRot = singleRunning.withRotation(offset: 1, manual: true)
        #expect(manualRot.hero?.agentId == "u1")
        #expect(manualRot.quickJump.map(\.agentId) == ["r1", "f1"])

        // Manual cycling persists across subsequent save() calls with same canonical hero & context
        WidgetDeckSharedStore.save(singleRunning, suiteName: suite)
        let cycled = WidgetDeckSharedStore.advanceManualRotation(suiteName: suite)
        #expect(cycled?.hero?.agentId == "u1")
        WidgetDeckSharedStore.save(singleRunning, suiteName: suite)
        let reloaded = WidgetDeckSharedStore.load(suiteName: suite)
        #expect(reloaded?.hero?.agentId == "u1")
        #expect(reloaded?.rotationIndex == 1)
    }
}
