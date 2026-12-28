import AppIntents
import Foundation
import RokBotCore
import RokBotLiveActivityKit
#if canImport(WidgetKit)
import WidgetKit
#endif

struct ToggleVoiceMuteIntent: LiveActivityIntent {
    static var title: LocalizedStringResource { "静音 / 取消静音" }
    static var description: IntentDescription { "切换 RokBot 实时语音通话的麦克风静音状态。" }

    @Parameter(title: "Agent ID")
    var agentId: String

    init() {
        self.agentId = ""
    }

    init(agentId: String) {
        self.agentId = agentId
    }

    func perform() async throws -> some IntentResult {
        RokBotLiveActivityActionStore.enqueue(
            RokBotLiveActivityPendingAction(kind: .toggleMute, agentId: agentId)
        )
        return .result()
    }
}

struct EndVoiceCallIntent: LiveActivityIntent {
    static var title: LocalizedStringResource { "挂断通话" }
    static var description: IntentDescription { "结束当前 RokBot 实时语音通话。" }

    @Parameter(title: "Agent ID")
    var agentId: String

    init() {
        self.agentId = ""
    }

    init(agentId: String) {
        self.agentId = agentId
    }

    func perform() async throws -> some IntentResult {
        RokBotLiveActivityActionStore.enqueue(
            RokBotLiveActivityPendingAction(kind: .endCall, agentId: agentId)
        )
        return .result()
    }
}

struct RejectApprovalIntent: LiveActivityIntent {
    static var title: LocalizedStringResource { "拒绝操作" }
    static var description: IntentDescription { "拒绝 RokBot 等待确认的高危操作。" }

    @Parameter(title: "Agent ID")
    var agentId: String

    @Parameter(title: "Entry ID")
    var entryId: String

    init() {
        self.agentId = ""
        self.entryId = ""
    }

    init(agentId: String, entryId: String) {
        self.agentId = agentId
        self.entryId = entryId
    }

    func perform() async throws -> some IntentResult {
        RokBotLiveActivityActionStore.enqueue(
            RokBotLiveActivityPendingAction(
                kind: .rejectApproval,
                agentId: agentId,
                entryId: entryId.isEmpty ? nil : entryId
            )
        )
        return .result()
    }
}

struct SkipActiveStepIntent: LiveActivityIntent {
    static var title: LocalizedStringResource { "跳过当前步骤" }
    static var description: IntentDescription { "中止 RokBot 当前卡住的工具步骤，让对话继续推进。" }

    @Parameter(title: "Agent ID")
    var agentId: String

    init() {
        self.agentId = ""
    }

    init(agentId: String) {
        self.agentId = agentId
    }

    func perform() async throws -> some IntentResult {
        RokBotLiveActivityActionStore.enqueue(
            RokBotLiveActivityPendingAction(kind: .skipActiveStep, agentId: agentId)
        )
        return .result()
    }
}

struct CycleSmartWidgetHeroIntent: AppIntent {
    static var title: LocalizedStringResource { "切换焦点卡片" }
    static var description: IntentDescription { "在 RokBot 桌面小卡片中切换展示下一个 Bot。" }

    init() {}

    func perform() async throws -> some IntentResult {
        WidgetDeckSharedStore.advanceManualRotation()
        #if canImport(WidgetKit)
        WidgetCenter.shared.reloadTimelines(ofKind: WidgetDeckSharedStore.widgetKind)
        #endif
        return .result()
    }
}
