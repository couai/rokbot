import Foundation

#if canImport(ActivityKit)
import ActivityKit
#endif

public enum RokBotLiveActivityConstants {
    public static let appGroupId = "group.dev.rokbot.app"
    public static let pendingActionDefaultsKey = "rokbot_pending_live_activity_action"
    public static let actionDarwinNotificationName = "dev.rokbot.app.live-activity-action"
    public static let shortTextMaxChars = 7
    public static let apnsMaxPayloadBytes = 4096
}

public enum RokBotLiveActivityKind: String, Codable, Sendable, Equatable {
    case voiceCall = "voice_call"
    case agentRun = "agent_run"
    case approval = "approval"
}

public enum RokBotLiveActivityPhase: String, Codable, Sendable, Equatable {
    case listening
    case speaking
    case muted
    case reconnecting
    case thinking
    case tool
    case subagents
    case waitingApproval = "waiting_approval"
    case done
    case error
}

public struct RokBotLiveActivityProgress: Codable, Hashable, Sendable {
    public var done: Int
    public var total: Int
    public var percent: Int?

    public init(done: Int, total: Int, percent: Int? = nil) {
        self.done = max(0, done)
        self.total = max(0, total)
        if let percent {
            self.percent = min(100, max(0, percent))
        } else if total > 0 {
            self.percent = min(100, max(0, Int((Double(max(0, done)) / Double(total) * 100.0).rounded())))
        } else {
            self.percent = nil
        }
    }

    public var fraction: Double {
        guard total > 0 else { return 0 }
        return min(1.0, max(0.0, Double(done) / Double(total)))
    }
}

public struct RokBotLiveActivityApproval: Codable, Hashable, Sendable {
    public var entryId: String
    public var toolName: String
    public var summary: String

    public init(entryId: String, toolName: String, summary: String) {
        self.entryId = entryId
        self.toolName = toolName
        self.summary = summary
    }
}

public struct RokBotLiveActivityContentState: Codable, Hashable, Sendable {
    public var kind: RokBotLiveActivityKind
    public var phase: RokBotLiveActivityPhase
    public var shortText: String
    public var headline: String
    public var caption: String?
    public var progress: RokBotLiveActivityProgress?
    public var runningWorkers: Int?
    public var lane: String?
    public var badgeLabel: String?
    public var workerModel: String?
    public var canSkipStep: Bool?
    public var pendingApproval: RokBotLiveActivityApproval?
    public var startedAtMs: Int64
    public var updatedAtMs: Int64
    public var deepLink: String
    public var isStaleHint: Bool?

    public init(
        kind: RokBotLiveActivityKind,
        phase: RokBotLiveActivityPhase,
        shortText: String,
        headline: String,
        caption: String? = nil,
        progress: RokBotLiveActivityProgress? = nil,
        runningWorkers: Int? = nil,
        lane: String? = nil,
        badgeLabel: String? = nil,
        workerModel: String? = nil,
        canSkipStep: Bool? = nil,
        pendingApproval: RokBotLiveActivityApproval? = nil,
        startedAtMs: Int64,
        updatedAtMs: Int64,
        deepLink: String,
        isStaleHint: Bool? = nil
    ) {
        self.kind = kind
        self.phase = phase
        self.shortText = RokBotLiveActivityFormatter.truncateShortText(shortText)
        self.headline = String(headline.prefix(160))
        self.caption = caption.map { String($0.prefix(200)) }
        self.progress = progress
        self.runningWorkers = runningWorkers
        self.lane = lane
        self.badgeLabel = badgeLabel.map { String($0.prefix(40)) }
        self.workerModel = workerModel.map { String($0.prefix(80)) }
        self.canSkipStep = canSkipStep
        self.pendingApproval = pendingApproval
        self.startedAtMs = max(0, startedAtMs)
        self.updatedAtMs = max(0, updatedAtMs)
        self.deepLink = deepLink
        self.isStaleHint = isStaleHint
    }

    public var startedDate: Date {
        Date(timeIntervalSince1970: Double(startedAtMs) / 1000.0)
    }

    public var timerInterval: ClosedRange<Date> {
        let start = startedDate
        let end = max(start.addingTimeInterval(1), Date(timeIntervalSince1970: Double(startedAtMs) / 1000.0 + 8 * 3600))
        return start...end
    }
}

public enum RokBotLiveActivityPendingActionKind: String, Codable, Sendable, Equatable {
    case toggleMute = "toggle_mute"
    case endCall = "end_call"
    case rejectApproval = "reject_approval"
    case skipActiveStep = "skip_active_step"
}

public struct RokBotLiveActivityPendingAction: Codable, Sendable, Equatable {
    public var kind: RokBotLiveActivityPendingActionKind
    public var agentId: String
    public var entryId: String?
    public var createdAtMs: Int64

    public init(
        kind: RokBotLiveActivityPendingActionKind,
        agentId: String,
        entryId: String? = nil,
        createdAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) {
        self.kind = kind
        self.agentId = agentId
        self.entryId = entryId
        self.createdAtMs = createdAtMs
    }
}

public enum RokBotLiveActivityActionStore {
    public static func enqueue(_ action: RokBotLiveActivityPendingAction) {
        let defaults = UserDefaults.standard
        if let data = try? JSONEncoder().encode(action) {
            defaults.set(data, forKey: RokBotLiveActivityConstants.pendingActionDefaultsKey)
        }
        postDarwinNotification()
    }

    public static func consume() -> RokBotLiveActivityPendingAction? {
        let defaults = UserDefaults.standard
        guard let data = defaults.data(forKey: RokBotLiveActivityConstants.pendingActionDefaultsKey) else {
            return nil
        }
        defaults.removeObject(forKey: RokBotLiveActivityConstants.pendingActionDefaultsKey)
        return try? JSONDecoder().decode(RokBotLiveActivityPendingAction.self, from: data)
    }

    private static func postDarwinNotification() {
        #if canImport(CoreFoundation)
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        let name = CFNotificationName(RokBotLiveActivityConstants.actionDarwinNotificationName as CFString)
        CFNotificationCenterPostNotification(center, name, nil, nil, true)
        #endif
    }
}

public enum RokBotLiveActivityFormatter {
    public static func truncateShortText(_ raw: String, maxChars: Int = RokBotLiveActivityConstants.shortTextMaxChars) -> String {
        let collapsed = raw
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")
        guard !collapsed.isEmpty else { return "" }
        let limit = max(1, maxChars)
        if collapsed.count <= limit {
            return collapsed
        }
        return String(collapsed.prefix(limit))
    }

    public static func deepLink(for agentId: String) -> String {
        let encoded = agentId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? agentId
        return "rokbot-local://agent/\(encoded)"
    }

    /// Computes filled segment flags for the sleek 5-segment progress bar in Dynamic Island / Lock Screen.
    public static func filledSegmentFlags(done: Int, total: Int, barSegments: Int = 5) -> [Bool] {
        let count = max(1, barSegments)
        guard total > 0 else { return Array(repeating: false, count: count) }
        let clampedDone = min(max(0, done), total)
        let filled = Int((Double(clampedDone) / Double(total) * Double(count)).rounded())
        return (0..<count).map { $0 < filled }
    }

    public static func runShortText(
        phase: RokBotLiveActivityPhase,
        done: Int?,
        total: Int?,
        runningWorkers: Int,
        goalRound: Int? = nil,
        goalMaxRounds: Int? = nil,
        isChinese: Bool = true
    ) -> String {
        if phase == .done { return isChinese ? "已完成" : "Done" }
        if phase == .error { return isChinese ? "出错" : "Error" }
        if phase == .waitingApproval { return isChinese ? "待确认" : "Review" }
        if let total, total > 0 {
            return truncateShortText("\(max(0, done ?? 0))/\(total)")
        }
        if let goalMaxRounds, goalMaxRounds > 0 {
            return truncateShortText("\(max(0, goalRound ?? 0))/\(goalMaxRounds)")
        }
        if runningWorkers > 0 {
            return truncateShortText(isChinese ? "\(runningWorkers)后台" : "\(runningWorkers) bg")
        }
        return isChinese ? "运行中" : "Live"
    }
}

#if canImport(ActivityKit) && os(iOS)
public struct RokBotActivityAttributes: ActivityAttributes, Sendable {
    public typealias ContentState = RokBotLiveActivityContentState

    public var activityId: String
    public var agentId: String
    public var agentName: String
    public var avatarShape: String
    public var avatarColorHex: String

    public init(
        activityId: String,
        agentId: String,
        agentName: String,
        avatarShape: String = "circle",
        avatarColorHex: String = "#1084FE"
    ) {
        self.activityId = activityId
        self.agentId = agentId
        self.agentName = agentName
        self.avatarShape = avatarShape
        self.avatarColorHex = avatarColorHex
    }
}
#endif
