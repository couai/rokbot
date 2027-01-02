import Foundation

// MARK: - Agent summary (API_CONTRACT §2.2)

public struct PendingAction: Sendable, Hashable, Codable {
    public enum Kind: String, Sendable, Codable { case question, approval }
    public var kind: Kind
    public var since: Double
    public var entryId: String?

    public init(kind: Kind, since: Double, entryId: String?) {
        self.kind = kind
        self.since = since
        self.entryId = entryId
    }
}

public struct AgentProgressStep: Sendable, Hashable, Codable, Identifiable {
    public var id: String
    public var title: String
    public var detail: String?
    public var status: String

    public init(id: String, title: String, detail: String? = nil, status: String = "pending") {
        self.id = id
        self.title = title
        self.detail = detail
        self.status = status
    }

    public init?(json: JSONValue, index: Int) {
        let label = json["title"]?.text ?? json["label"]?.text ?? json["name"]?.text ?? json["text"]?.text ?? json["summary"]?.text
        guard let label, !label.isEmpty else { return nil }
        self.id = json["id"]?.text ?? "step-\(index)"
        self.title = label
        self.detail = json["detail"]?.text ?? json["subtitle"]?.text ?? json["statusText"]?.text
        let rawStatus = json["status"]?.text?.lowercased()
        if let rawStatus, !rawStatus.isEmpty {
            self.status = rawStatus
        } else if json["done"]?.bool == true || json["completed"]?.bool == true {
            self.status = "done"
        } else {
            self.status = "pending"
        }
    }

    public var isDone: Bool {
        status == "done" || status == "completed" || status == "success"
    }

    public var isActive: Bool {
        status == "running" || status == "in_progress" || status == "in-progress" || status == "active"
    }

    public var isFailed: Bool {
        status == "failed" || status == "error" || status == "blocked"
    }
}

public struct AgentActiveProgressWorkerPreview: Sendable, Hashable, Codable, Identifiable {
    public var id: String
    public var title: String?
    public var activity: String?
    public var model: String?
    public var steps: Int?
    public var startedAtMs: Double?
    public var kind: String?

    public init(id: String, title: String? = nil, activity: String? = nil,
                model: String? = nil, steps: Int? = nil, startedAtMs: Double? = nil,
                kind: String? = nil) {
        self.id = id
        self.title = title
        self.activity = activity
        self.model = model
        self.steps = steps
        self.startedAtMs = startedAtMs
        self.kind = kind
    }

    public init?(json: JSONValue, index: Int) {
        guard !json.isNull, json.object != nil else { return nil }
        let id = json["id"]?.text ?? "worker-\(index)"
        self.init(
            id: id,
            title: json["title"]?.text,
            activity: json["activity"]?.text,
            model: json["model"]?.text,
            steps: json["steps"]?.int,
            startedAtMs: json["startedAtMs"]?.double,
            kind: json["kind"]?.text
        )
    }
}

public struct AgentActiveProgress: Sendable, Hashable, Codable {
    public var title: String?
    public var summary: String?
    public var currentStep: String?
    public var phase: String?
    public var kind: String?
    public var lane: String?
    public var workerModel: String?
    public var done: Int
    public var total: Int
    public var open: Int
    public var blocked: Int
    public var runningWorkers: Int
    public var runningJobs: Int
    public var pendingApprovals: Int
    public var planStatus: String?
    public var planTitle: String?
    public var goalStatus: String?
    public var goalObjective: String?
    public var goalRound: Int?
    public var goalMaxRounds: Int?
    public var touchedFilesCount: Int
    public var lastVerificationPassed: Bool?
    public var liveStepIndex: Int?
    public var liveStepToolName: String?
    public var liveStepDetail: String?
    public var liveStepStartedAtMs: Double?
    public var steps: [AgentProgressStep]
    public var workersPreview: [AgentActiveProgressWorkerPreview]

    public init(title: String? = nil, summary: String? = nil, currentStep: String? = nil,
                phase: String? = nil, kind: String? = nil, lane: String? = nil,
                workerModel: String? = nil, done: Int = 0, total: Int = 0, open: Int = 0,
                blocked: Int = 0, runningWorkers: Int = 0, runningJobs: Int = 0,
                pendingApprovals: Int = 0, planStatus: String? = nil, planTitle: String? = nil,
                goalStatus: String? = nil, goalObjective: String? = nil,
                goalRound: Int? = nil, goalMaxRounds: Int? = nil,
                touchedFilesCount: Int = 0, lastVerificationPassed: Bool? = nil,
                liveStepIndex: Int? = nil, liveStepToolName: String? = nil,
                liveStepDetail: String? = nil, liveStepStartedAtMs: Double? = nil,
                steps: [AgentProgressStep] = [],
                workersPreview: [AgentActiveProgressWorkerPreview] = []) {
        self.title = title
        self.summary = summary
        self.currentStep = currentStep
        self.phase = phase
        self.kind = kind
        self.lane = lane
        self.workerModel = workerModel
        self.done = done
        self.total = total
        self.open = open
        self.blocked = blocked
        self.runningWorkers = runningWorkers
        self.runningJobs = runningJobs
        self.pendingApprovals = pendingApprovals
        self.planStatus = planStatus
        self.planTitle = planTitle
        self.goalStatus = goalStatus
        self.goalObjective = goalObjective
        self.goalRound = goalRound
        self.goalMaxRounds = goalMaxRounds
        self.touchedFilesCount = touchedFilesCount
        self.lastVerificationPassed = lastVerificationPassed
        self.liveStepIndex = liveStepIndex
        self.liveStepToolName = liveStepToolName
        self.liveStepDetail = liveStepDetail
        self.liveStepStartedAtMs = liveStepStartedAtMs
        self.steps = steps
        self.workersPreview = workersPreview
    }

    public init?(json: JSONValue) {
        guard !json.isNull, json.object != nil else { return nil }
        let title = json["title"]?.text
        let summary = json["summary"]?.text ?? json["text"]?.text
        let currentStep = json["currentStep"]?.text ?? json["step"]?.text
        let phase = json["phase"]?.text
        let kind = json["kind"]?.text
        let lane = json["lane"]?.text
        let workerModel = json["workerModel"]?.text
        let done = json["done"]?.int ?? json["completedCount"]?.int ?? 0
        let total = json["total"]?.int ?? json["totalCount"]?.int ?? 0
        let open = json["open"]?.int ?? 0
        let blocked = json["blocked"]?.int ?? 0
        let runningWorkers = json["runningWorkers"]?.int ?? 0
        let runningJobs = json["runningJobs"]?.int ?? 0
        let pendingApprovals = json["pendingApprovals"]?.int ?? 0
        let planStatus = json["planStatus"]?.text
        let planTitle = json["planTitle"]?.text
        let goalStatus = json["goalStatus"]?.text
        let goalObjective = json["goalObjective"]?.text
        let goalRound = json["goalRound"]?.int
        let goalMaxRounds = json["goalMaxRounds"]?.int
        let touchedFilesCount = json["touchedFilesCount"]?.int ?? 0
        let lastVerificationPassed = json["lastVerificationPassed"]?.bool
        let liveStepObj = json["liveStep"]
        let liveStepIndex = liveStepObj?["stepIndex"]?.int
        let liveStepToolName = liveStepObj?["toolName"]?.text
        let liveStepDetail = liveStepObj?["detail"]?.text
        let liveStepStartedAtMs = liveStepObj?["startedAtMs"]?.double
        let rawSteps = json["steps"]?.array ?? json["tasks"]?.array ?? json["items"]?.array ?? []
        let steps = rawSteps.enumerated().compactMap { AgentProgressStep(json: $1, index: $0) }
        let rawWorkers = json["workersPreview"]?.array ?? []
        let workersPreview = rawWorkers.enumerated().compactMap { AgentActiveProgressWorkerPreview(json: $1, index: $0) }
        let hasRichSignal = runningWorkers > 0 || runningJobs > 0 || !workersPreview.isEmpty || pendingApprovals > 0 ||
            planStatus != nil || goalStatus != nil || liveStepIndex != nil
        if title == nil && summary == nil && currentStep == nil && total == 0 && steps.isEmpty && !hasRichSignal {
            return nil
        }
        self.init(
            title: title,
            summary: summary,
            currentStep: currentStep,
            phase: phase,
            kind: kind,
            lane: lane,
            workerModel: workerModel,
            done: done,
            total: total,
            open: open,
            blocked: blocked,
            runningWorkers: runningWorkers,
            runningJobs: runningJobs,
            pendingApprovals: pendingApprovals,
            planStatus: planStatus,
            planTitle: planTitle,
            goalStatus: goalStatus,
            goalObjective: goalObjective,
            goalRound: goalRound,
            goalMaxRounds: goalMaxRounds,
            touchedFilesCount: touchedFilesCount,
            lastVerificationPassed: lastVerificationPassed,
            liveStepIndex: liveStepIndex,
            liveStepToolName: liveStepToolName,
            liveStepDetail: liveStepDetail,
            liveStepStartedAtMs: liveStepStartedAtMs,
            steps: steps,
            workersPreview: workersPreview
        )
    }

    public var headline: String {
        currentStep ?? title ?? summary ?? L10n.t("正在处理…", "Working…")
    }

    public var cardTitle: String {
        title ?? summary ?? currentStep ?? L10n.t("任务实时进度", "Live Task Progress")
    }

    public var progressFraction: Double? {
        if total > 0 {
            return min(1.0, max(0.0, Double(done) / Double(total)))
        }
        if !steps.isEmpty {
            let completed = steps.filter(\.isDone).count
            return Double(completed) / Double(steps.count)
        }
        return nil
    }
}

public struct SessionProjectionPlan: Sendable, Hashable, Codable {
    public var status: String?
    public var title: String?

    public init(status: String? = nil, title: String? = nil) {
        self.status = status
        self.title = title
    }

    public init?(json: JSONValue) {
        guard !json.isNull, json.object != nil else { return nil }
        self.init(status: json["status"]?.text, title: json["title"]?.text)
    }
}

public struct SessionProjectionGoal: Sendable, Hashable, Codable {
    public var status: String?
    public var objective: String?
    public var roundsCompleted: Int?
    public var maxRounds: Int?

    public init(status: String? = nil, objective: String? = nil,
                roundsCompleted: Int? = nil, maxRounds: Int? = nil) {
        self.status = status
        self.objective = objective
        self.roundsCompleted = roundsCompleted
        self.maxRounds = maxRounds
    }

    public init?(json: JSONValue) {
        guard !json.isNull, json.object != nil else { return nil }
        self.init(
            status: json["status"]?.text,
            objective: json["objective"]?.text,
            roundsCompleted: json["roundsCompleted"]?.int,
            maxRounds: json["maxRounds"]?.int
        )
    }
}

public struct SessionProjectionSubagent: Sendable, Hashable, Codable, Identifiable {
    public var id: String
    public var title: String?
    public var prompt: String?
    public var status: String?
    public var model: String?
    public var currentActivity: String?
    public var stepsCompleted: Int?
    public var startedAtMs: Double?

    public init(id: String, title: String? = nil, prompt: String? = nil, status: String? = nil,
                model: String? = nil, currentActivity: String? = nil,
                stepsCompleted: Int? = nil, startedAtMs: Double? = nil) {
        self.id = id
        self.title = title
        self.prompt = prompt
        self.status = status
        self.model = model
        self.currentActivity = currentActivity
        self.stepsCompleted = stepsCompleted
        self.startedAtMs = startedAtMs
    }

    public init?(json: JSONValue, index: Int) {
        guard !json.isNull, json.object != nil else { return nil }
        let id = json["id"]?.text ?? "sub-\(index)"
        self.init(
            id: id,
            title: json["title"]?.text,
            prompt: json["prompt"]?.text,
            status: json["status"]?.text,
            model: json["model"]?.text,
            currentActivity: json["currentActivity"]?.text,
            stepsCompleted: json["stepsCompleted"]?.int,
            startedAtMs: json["startedAtMs"]?.double
        )
    }
}

public struct SessionProjectionBackgroundJob: Sendable, Hashable, Codable, Identifiable {
    public var jobId: String
    public var command: String?
    public var label: String?
    public var waitingFor: String?
    public var status: String?
    public var startedAtMs: Double?

    public var id: String { jobId }

    public init(jobId: String, command: String? = nil, label: String? = nil, waitingFor: String? = nil, status: String? = nil, startedAtMs: Double? = nil) {
        self.jobId = jobId
        self.command = command
        self.label = label
        self.waitingFor = waitingFor
        self.status = status
        self.startedAtMs = startedAtMs
    }

    public init?(json: JSONValue, index: Int) {
        guard !json.isNull, json.object != nil else { return nil }
        let id = json["jobId"]?.text ?? json["id"]?.text ?? "job-\(index)"
        self.init(
            jobId: id,
            command: json["command"]?.text,
            label: json["label"]?.text,
            waitingFor: json["waitingFor"]?.text,
            status: json["status"]?.text,
            startedAtMs: json["startedAtMs"]?.double
        )
    }
}

public struct SessionProjection: Sendable, Hashable, Codable {
    public var version: Int
    public var agentId: String
    public var generatedAtMs: Double?
    public var isRunning: Bool
    public var plan: SessionProjectionPlan?
    public var goal: SessionProjectionGoal?
    public var touchedFilesCount: Int
    public var lastVerificationPassed: Bool?
    public var lastVerificationAtMs: Double?
    public var activeSubagents: [SessionProjectionSubagent]
    public var backgroundJobs: [SessionProjectionBackgroundJob]
    public var pendingApprovalsCount: Int
    public var fileSnapshotsCount: Int

    public init(version: Int = 1, agentId: String, generatedAtMs: Double? = nil,
                isRunning: Bool = false, plan: SessionProjectionPlan? = nil,
                goal: SessionProjectionGoal? = nil, touchedFilesCount: Int = 0,
                lastVerificationPassed: Bool? = nil,
                lastVerificationAtMs: Double? = nil,
                activeSubagents: [SessionProjectionSubagent] = [],
                backgroundJobs: [SessionProjectionBackgroundJob] = [],
                pendingApprovalsCount: Int = 0, fileSnapshotsCount: Int = 0) {
        self.version = version
        self.agentId = agentId
        self.generatedAtMs = generatedAtMs
        self.isRunning = isRunning
        self.plan = plan
        self.goal = goal
        self.touchedFilesCount = touchedFilesCount
        self.lastVerificationPassed = lastVerificationPassed
        self.lastVerificationAtMs = lastVerificationAtMs
        self.activeSubagents = activeSubagents
        self.backgroundJobs = backgroundJobs
        self.pendingApprovalsCount = pendingApprovalsCount
        self.fileSnapshotsCount = fileSnapshotsCount
    }

    public init?(json: JSONValue) {
        let root = json["projection"] ?? json
        guard !root.isNull, root.object != nil else { return nil }
        let agentId = root["agentId"]?.text ?? ""
        let ws = root["workingState"]
        let touched = ws?["touchedFiles"]?.array?.count ?? 0
        let verifs = ws?["verifications"]?.array ?? []
        let lastVerifPassed = verifs.last?["passed"]?.bool
        let lastVerifAtMs = verifs.last?["atMs"]?.double
        let subagents = (root["activeSubagents"]?.array ?? []).enumerated().compactMap {
            SessionProjectionSubagent(json: $1, index: $0)
        }
        let jobs = (root["backgroundJobs"]?.array ?? []).enumerated().compactMap {
            SessionProjectionBackgroundJob(json: $1, index: $0)
        }
        self.init(
            version: root["version"]?.int ?? 1,
            agentId: agentId,
            generatedAtMs: root["generatedAtMs"]?.double,
            isRunning: root["status"]?["isRunning"]?.bool ?? false,
            plan: root["plan"].flatMap(SessionProjectionPlan.init(json:)),
            goal: root["goal"].flatMap(SessionProjectionGoal.init(json:)),
            touchedFilesCount: touched,
            lastVerificationPassed: lastVerifPassed,
            lastVerificationAtMs: lastVerifAtMs,
            activeSubagents: subagents,
            backgroundJobs: jobs,
            pendingApprovalsCount: root["pendingApprovalsCount"]?.int ?? 0,
            fileSnapshotsCount: root["fileSnapshotsCount"]?.int ?? 0
        )
    }
}

public struct ActivityPopoverWorkerItem: Sendable, Hashable, Identifiable {
    public var id: String
    public var title: String
    public var activity: String?
    public var model: String?
    public var steps: Int?
    public var startedAtMs: Double?
    public var kind: String

    public init(id: String, title: String, activity: String? = nil, model: String? = nil,
                steps: Int? = nil, startedAtMs: Double? = nil, kind: String = "subagent") {
        self.id = id
        self.title = title
        self.activity = activity
        self.model = model
        self.steps = steps
        self.startedAtMs = startedAtMs
        self.kind = kind
    }
}

public struct ActivityPopoverSnapshot: Sendable, Hashable {
    public static let verificationFreshnessMs: Double = 30 * 60 * 1000

    public var workers: [ActivityPopoverWorkerItem]
    public var jobs: [SessionProjectionBackgroundJob]
    public var planStatus: String?
    public var planTitle: String?
    public var hasPlan: Bool
    public var goalStatus: String?
    public var goalObjective: String?
    public var goalRound: Int
    public var goalMaxRounds: Int?
    public var hasGoal: Bool
    public var touchedFilesCount: Int
    public var freshVerificationPassed: Bool?
    public var earliestStartedAtMs: Double?
    public var activeBgCount: Int
    public var needsAttention: Bool

    public static func isRunningSubagentStatus(_ status: String?) -> Bool {
        guard let raw = status?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return true
        }
        let lower = raw.lowercased()
        return lower == "running" || lower == "in_progress"
    }

    public static func formatCompactElapsed(seconds: Int) -> String {
        let safe = max(0, seconds)
        if safe < 60 { return "\(safe)s" }
        if safe < 3600 {
            let m = safe / 60
            let s = safe % 60
            return s == 0 ? "\(m)m" : String(format: "%dm %02ds", m, s)
        }
        let h = safe / 3600
        let m = (safe % 3600) / 60
        return String(format: "%dh %02dm", h, m)
    }

    public static func resolve(
        activeProgress ap: AgentActiveProgress?,
        projection proj: SessionProjection?,
        isRunning: Bool,
        nowMs: Double,
        fallbackTaskLabel: String = "Background task"
    ) -> ActivityPopoverSnapshot {
        let previewWorkers = ap?.workersPreview ?? []

        let workers: [ActivityPopoverWorkerItem] = {
            if let proj {
                let liveSubs = proj.activeSubagents
                    .filter { isRunningSubagentStatus($0.status) }
                    .prefix(8)
                    .map { sub in
                        let resolvedTitle = sub.title.flatMap { $0.isEmpty ? nil : $0 }
                            ?? sub.prompt.flatMap { $0.isEmpty ? nil : String($0.prefix(60)) }
                            ?? fallbackTaskLabel
                        return ActivityPopoverWorkerItem(
                            id: sub.id,
                            title: resolvedTitle,
                            activity: sub.currentActivity.flatMap { $0.isEmpty ? nil : $0 },
                            model: sub.model.flatMap { $0.isEmpty ? nil : $0 },
                            steps: sub.stepsCompleted.flatMap { $0 > 0 ? $0 : nil },
                            startedAtMs: sub.startedAtMs.flatMap { $0 > 0 ? $0 : nil },
                            kind: "subagent"
                        )
                    }
                let existingIds = Set(liveSubs.map(\.id))
                let acpPreview = previewWorkers
                    .filter { ($0.kind ?? "").lowercased() == "acp" && !existingIds.contains($0.id) }
                    .map { w in
                        ActivityPopoverWorkerItem(
                            id: w.id,
                            title: w.title.flatMap { $0.isEmpty ? nil : $0 } ?? fallbackTaskLabel,
                            activity: w.activity.flatMap { $0.isEmpty ? nil : $0 },
                            model: w.model.flatMap { $0.isEmpty ? nil : $0 },
                            steps: w.steps.flatMap { $0 > 0 ? $0 : nil },
                            startedAtMs: w.startedAtMs.flatMap { $0 > 0 ? $0 : nil },
                            kind: "acp"
                        )
                    }
                return Array((liveSubs + acpPreview).prefix(8))
            }
            return Array(previewWorkers
                .filter { ($0.kind ?? "").lowercased() != "job" }
                .prefix(8)
                .map { w in
                    ActivityPopoverWorkerItem(
                        id: w.id,
                        title: w.title.flatMap { $0.isEmpty ? nil : $0 } ?? fallbackTaskLabel,
                        activity: w.activity.flatMap { $0.isEmpty ? nil : $0 },
                        model: w.model.flatMap { $0.isEmpty ? nil : $0 },
                        steps: w.steps.flatMap { $0 > 0 ? $0 : nil },
                        startedAtMs: w.startedAtMs.flatMap { $0 > 0 ? $0 : nil },
                        kind: w.kind.flatMap { $0.isEmpty ? nil : $0 } ?? "subagent"
                    )
                })
        }()

        let jobs: [SessionProjectionBackgroundJob] = {
            if let proj {
                return Array(proj.backgroundJobs
                    .filter { ($0.status ?? "").lowercased() == "running" }
                    .prefix(6))
            }
            return Array(previewWorkers
                .filter { ($0.kind ?? "").lowercased() == "job" }
                .prefix(6)
                .map { w in
                    SessionProjectionBackgroundJob(
                        jobId: w.id,
                        command: w.title,
                        label: w.title,
                        waitingFor: w.activity,
                        status: "running",
                        startedAtMs: w.startedAtMs
                    )
                })
        }()

        let planStatus = proj?.plan?.status ?? ap?.planStatus
        let planTitle = (proj?.plan?.title).flatMap { $0.isEmpty ? nil : $0 } ?? ap?.planTitle
        let hasPlan = planStatus == "planning" || planStatus == "awaiting_approval"

        let goalStatus = proj?.goal?.status ?? ap?.goalStatus
        let goalObjective = (proj?.goal?.objective).flatMap { $0.isEmpty ? nil : $0 } ?? ap?.goalObjective
        let goalRound = proj?.goal?.roundsCompleted ?? ap?.goalRound ?? 0
        let goalMaxRounds = proj?.goal?.maxRounds ?? ap?.goalMaxRounds
        let hasGoal = goalStatus == "active" || goalStatus == "paused" || goalStatus == "blocked"

        var startCandidates: [Double] = []
        for w in workers {
            if let s = w.startedAtMs, s > 0 { startCandidates.append(s) }
        }
        for j in jobs {
            if let s = j.startedAtMs, s > 0 { startCandidates.append(s) }
        }
        if isRunning, let s = ap?.liveStepStartedAtMs, s > 0 {
            startCandidates.append(s)
        }
        let earliestStartedAtMs = startCandidates.min()

        let touchedFilesCount = proj?.touchedFilesCount ?? ap?.touchedFilesCount ?? 0
        let freshVerificationPassed: Bool? = {
            if let passed = proj?.lastVerificationPassed {
                if let at = proj?.lastVerificationAtMs, at > 0 {
                    let withinWindow = (nowMs - at) <= verificationFreshnessMs
                    let afterActiveStart = earliestStartedAtMs.map { at >= $0 - 60_000 } ?? true
                    return (withinWindow && afterActiveStart) ? passed : nil
                }
                return passed
            }
            if proj == nil {
                return ap?.lastVerificationPassed
            }
            return nil
        }()

        let activeBgCount = workers.count + jobs.count
        let needsAttention = planStatus == "awaiting_approval" || goalStatus == "blocked"

        return ActivityPopoverSnapshot(
            workers: workers,
            jobs: jobs,
            planStatus: planStatus,
            planTitle: planTitle,
            hasPlan: hasPlan,
            goalStatus: goalStatus,
            goalObjective: goalObjective,
            goalRound: goalRound,
            goalMaxRounds: goalMaxRounds,
            hasGoal: hasGoal,
            touchedFilesCount: touchedFilesCount,
            freshVerificationPassed: freshVerificationPassed,
            earliestStartedAtMs: earliestStartedAtMs,
            activeBgCount: activeBgCount,
            needsAttention: needsAttention
        )
    }
}

/// A Bot or group row. Decoded leniently from the raw JSON so that unknown or
/// missing fields never break the roster.
public struct AgentSummary: Sendable, Hashable, Identifiable, Codable {
    public var id: String
    public var name: String
    public var title: String
    public var description: String
    public var avatarUrl: String?
    public var avatarDataUrl: String?
    public var avatarVersion: String?
    public var avatarColor: String?
    public var avatarShape: String?
    public var avatarStyle: BotAvatarStyle
    public var explicitAvatarStyle: BotAvatarStyle?
    public var createdAtMs: Double
    public var updatedAtMs: Double
    public var isRunning: Bool
    public var isComposingMessage: Bool
    public var lastEntryText: String?
    public var lastEntryAttachmentCount: Int
    public var lastEntryAttachmentKind: String?
    public var lastMessagePreview: String?
    public var lastMessagePreviewSource: String?
    public var lastMessageAuthorId: String?
    public var hasUnread: Bool
    public var unreadCount: Int
    public var lastViewedAt: Double
    public var lastActivityAt: Double
    public var lastMessageAt: Double?
    public var pendingAction: PendingAction?
    public var awaitingUserResponse: Bool
    public var awaitingSummary: String?
    public var notifyOnUpdatesEnabled: Bool
    public var isHiddenFromSidebar: Bool
    public var origin: String?
    public var isMainAgentFlag: Bool
    public var isGroup: Bool
    public var memberIds: [String]
    public var progressText: String?
    public var activeProgress: AgentActiveProgress?
    public var ownerUserId: String?
    public var ownerUsername: String?
    public var ownerDisplayName: String?

    public var isMain: Bool {
        isMainAgentFlag || id == "main" || origin == "system"
    }

    public init(id: String, name: String, title: String = "", description: String = "",
                isRunning: Bool = false, hasUnread: Bool = false, unreadCount: Int = 0,
                lastMessageAt: Double? = nil, lastViewedAt: Double = 0, isGroup: Bool = false,
                memberIds: [String] = [], pendingAction: PendingAction? = nil) {
        self.id = id
        self.name = name
        self.title = title
        self.description = description
        self.avatarUrl = nil
        self.avatarDataUrl = nil
        self.avatarVersion = nil
        self.avatarColor = nil
        self.avatarShape = nil
        self.avatarStyle = .defaultStyle
        self.explicitAvatarStyle = nil
        self.createdAtMs = 0
        self.updatedAtMs = 0
        self.isRunning = isRunning
        self.isComposingMessage = false
        self.lastEntryText = nil
        self.lastEntryAttachmentCount = 0
        self.lastEntryAttachmentKind = nil
        self.lastMessagePreview = nil
        self.lastMessagePreviewSource = nil
        self.lastMessageAuthorId = nil
        self.hasUnread = hasUnread
        self.unreadCount = unreadCount
        self.lastViewedAt = lastViewedAt
        self.lastActivityAt = 0
        self.lastMessageAt = lastMessageAt
        self.pendingAction = pendingAction
        self.awaitingUserResponse = false
        self.awaitingSummary = nil
        self.notifyOnUpdatesEnabled = false
        self.isHiddenFromSidebar = false
        self.origin = nil
        self.isMainAgentFlag = (id == "main")
        self.isGroup = isGroup
        self.memberIds = memberIds
        self.progressText = nil
        self.activeProgress = nil
        self.ownerUserId = nil
        self.ownerUsername = nil
        self.ownerDisplayName = nil
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.string, !id.isEmpty else { return nil }
        self.init(id: id, name: json["name"]?.string ?? id)
        title = json["title"]?.string ?? ""
        description = json["description"]?.string ?? ""
        avatarUrl = json["avatarUrl"]?.text
        avatarDataUrl = json["avatarDataUrl"]?.text
        if let rawVer = json["avatarVersion"]?.string?.trimmingCharacters(in: .whitespacesAndNewlines),
           !rawVer.isEmpty,
           rawVer.lowercased() != "null" {
            avatarVersion = rawVer
        } else {
            avatarVersion = nil
        }
        avatarColor = json["avatarColor"]?.string
        avatarShape = json["avatarShape"]?.string
        let rawStyle = json["avatarStyle"]?.string
        explicitAvatarStyle = rawStyle.flatMap(BotAvatarStyle.init(rawValue:))
        avatarStyle = BotAvatarStyle.from(id: rawStyle)
        createdAtMs = json["createdAtMs"]?.double ?? json["createdAt"]?.double ?? 0
        updatedAtMs = json["updatedAtMs"]?.double ?? json["updatedAt"]?.double ?? 0
        isRunning = json["isRunning"]?.bool ?? false
        isComposingMessage = json["isComposingMessage"]?.bool ?? false
        if let last = json["lastEntry"], !last.isNull {
            if last["kind"]?.string == "attachment" {
                lastEntryAttachmentCount = last["count"]?.int ?? 1
                lastEntryAttachmentKind = last["kinds"]?[0]?["kind"]?.string
            } else {
                lastEntryText = last["text"]?.string
            }
        }
        lastMessagePreview = json["lastMessagePreview"]?.string
        lastMessagePreviewSource = json["lastMessagePreviewSource"]?.string
        lastMessageAuthorId = json["lastMessageAuthorId"]?.string
        hasUnread = json["hasUnread"]?.bool ?? false
        unreadCount = json["unreadCount"]?.int ?? 0
        lastViewedAt = json["lastViewedAt"]?.double ?? 0
        lastActivityAt = json["lastActivityAt"]?.double ?? 0
        lastMessageAt = json["lastMessageAt"]?.double
        if let pa = json["pendingAction"], let kind = pa["kind"]?.string.flatMap(PendingAction.Kind.init(rawValue:)) {
            pendingAction = PendingAction(kind: kind, since: pa["since"]?.double ?? 0, entryId: pa["entryId"]?.string)
        }
        if let a = json["awaitingUserResponse"], !a.isNull, a.bool != false {
            awaitingUserResponse = true
            awaitingSummary = a["summary"]?.string ?? a["reason"]?.string ?? a["prompt"]?.string
        }
        notifyOnUpdatesEnabled = json["notifyOnUpdatesEnabled"]?.bool ?? json["notificationsEnabled"]?.bool ?? false
        isHiddenFromSidebar = json["isHiddenFromSidebar"]?.bool ?? false
        origin = json["origin"]?.string
        isMainAgentFlag = json["isMain"]?.bool ?? (id == "main" || origin == "system")
        isGroup = json["isGroup"]?.bool ?? false
        memberIds = json["memberIds"]?.array?.compactMap(\.string) ?? []
        if let p = json["activeProgress"] {
            activeProgress = AgentActiveProgress(json: p)
            progressText = p["summary"]?.string ?? p["title"]?.string ?? p["text"]?.string ?? p["currentStep"]?.string
        }
        ownerUserId = json["ownerUserId"]?.string
        ownerUsername = json["ownerUsername"]?.string
        ownerDisplayName = json["ownerDisplayName"]?.string
    }

    public var hasActiveBackgroundWork: Bool {
        guard let prog = activeProgress else { return false }
        if max(0, prog.runningWorkers) + max(0, prog.runningJobs) > 0 { return true }
        if !prog.workersPreview.isEmpty { return true }
        if prog.phase?.lowercased() == "working",
           prog.lane?.lowercased() == "worker" || prog.kind?.lowercased() == "workers" {
            return true
        }
        return false
    }

    /// Structured single-line rich preview separating media badge, leading TTS prosody tags,
    /// and normalized inline-markdown body text.
    public var parsedRichPreview: ParsedRichPreview {
        if lastEntryAttachmentCount > 0 {
            let kind = PreviewMediaKind.fromAttachmentKind(lastEntryAttachmentKind)
            let rawPrev = (lastMessagePreview ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let stripped = PreviewRichParser.stripLeadingMediaPrefix(rawPrev)
            let (tones, rest) = PreviewRichParser.extractLeadingToneTags(
                stripped.rest.normalizedRichPreviewMarkdown
            )
            return ParsedRichPreview(
                mediaKind: kind,
                mediaCount: lastEntryAttachmentCount > 1 ? lastEntryAttachmentCount : nil,
                toneTags: tones,
                body: rest
            )
        }
        let rawSource: String
        if let t = lastEntryText, !t.isEmpty {
            rawSource = t
        } else {
            rawSource = lastMessagePreview ?? ""
        }
        return PreviewRichParser.parse(rawSource)
    }

    /// Raw single-line rich-text preview preserving inline markdown (`**bold**`, `` `code` ``, etc.)
    /// with block markers & truncated trailing delimiters normalized cleanly.
    public var rawPreviewText: String {
        if let t = lastEntryText, !t.isEmpty {
            let clean = t.normalizedRichPreviewMarkdown
            return clean.isEmpty ? t.singleLine : clean
        }
        if lastEntryAttachmentCount > 0 {
            let label = AttachmentKindLabel.label(for: lastEntryAttachmentKind)
            return lastEntryAttachmentCount > 1 ? "\(label) ×\(lastEntryAttachmentCount)" : label
        }
        let raw = lastMessagePreview ?? ""
        let clean = raw.normalizedRichPreviewMarkdown
        return clean.isEmpty ? raw.singleLine : clean
    }

    /// Plain text for a Home row preview (UX_SPEC §3.3).
    public var previewText: String {
        if let t = lastEntryText, !t.isEmpty {
            let clean = t.strippedMarkdownPreview
            return clean.isEmpty ? t.singleLine : clean
        }
        if lastEntryAttachmentCount > 0 {
            let label = AttachmentKindLabel.label(for: lastEntryAttachmentKind)
            return lastEntryAttachmentCount > 1 ? "\(label) ×\(lastEntryAttachmentCount)" : label
        }
        let raw = lastMessagePreview ?? ""
        let clean = raw.strippedMarkdownPreview
        return clean.isEmpty ? raw.singleLine : clean
    }

    /// The timestamp used for ordering and the row time label.
    public var sortTimestamp: Double {
        lastMessageAt ?? (lastActivityAt > 0 ? lastActivityAt : updatedAtMs)
    }
}

public enum AttachmentKindLabel {
    public static func label(for kind: String?) -> String {
        switch kind {
        case "image": return L10n.t("[图片]", "[Image]")
        case "video": return L10n.t("[视频]", "[Video]")
        case "audio": return L10n.t("[语音]", "[Audio]")
        default: return L10n.t("[附件]", "[File]")
        }
    }
}

public func formatReasoningDuration(ms: Double?) -> String {
    let totalSeconds = max(1, Int(((ms ?? 1000.0) / 1000.0).rounded()))
    if totalSeconds < 60 {
        return "\(totalSeconds)s"
    }
    let minutes = totalSeconds / 60
    let seconds = totalSeconds % 60
    if seconds == 0 {
        return "\(minutes)m"
    }
    return "\(minutes)m \(seconds)s"
}

public func formatShortClock(_ seconds: Double) -> String {
    let total = max(0, Int(seconds.rounded(.down)))
    return String(format: "%d:%02d", total / 60, total % 60)
}

public enum PreviewMediaKind: String, Sendable, Hashable, Codable {
    case voice
    case voiceCall
    case image
    case video
    case file

    public static func fromAttachmentKind(_ raw: String?) -> PreviewMediaKind {
        switch (raw ?? "").lowercased() {
        case "audio", "voice", "voice-memo", "voice_memo": return .voice
        case "voice-call", "voice_call": return .voiceCall
        case "image", "photo": return .image
        case "video": return .video
        default: return .file
        }
    }

    public var label: String {
        switch self {
        case .voice: return L10n.t("语音", "Voice")
        case .voiceCall: return L10n.t("通话", "Call")
        case .image: return L10n.t("图片", "Photo")
        case .video: return L10n.t("视频", "Video")
        case .file: return L10n.t("文件", "File")
        }
    }

    public var systemImage: String {
        switch self {
        case .voice: return "waveform"
        case .voiceCall: return "phone.fill"
        case .image: return "photo"
        case .video: return "film"
        case .file: return "paperclip"
        }
    }
}

public struct ParsedRichPreview: Sendable, Hashable {
    public var mediaKind: PreviewMediaKind?
    public var mediaCount: Int?
    public var toneTags: [String]
    public var body: String

    public init(
        mediaKind: PreviewMediaKind? = nil,
        mediaCount: Int? = nil,
        toneTags: [String] = [],
        body: String = ""
    ) {
        self.mediaKind = mediaKind
        self.mediaCount = mediaCount
        self.toneTags = toneTags
        self.body = body
    }
}

public enum PreviewRichParser {
    private static let prosodyWords =
        "whisper|whispering|soft|softly|gentle|gently|happy|cheerful|excited|laugh|laughing|chuckle|chuckling|giggle|sigh|sighing|sad|angry|calm|serious|nervous|surprised|sarcastic|playful|tired|warm|warmly|pause|break|gasp|sob|yawn|hum|singing"

    private static let voiceCallPrefixRx = try? NSRegularExpression(
        pattern: #"^\[(?:voice\s*call(?:\s*receipt)?|语音通话)(?:\s*[:：]\s*([^\]]+))?\]\s*[:：]?\s*"#,
        options: [.caseInsensitive]
    )
    private static let voicePrefixRx = try? NSRegularExpression(
        pattern: #"^\[(?:voice\s*note|voice\s*memo|voice|audio|语音|语音条|语音消息)\](?:\s*[×x]\s*(\d+))?\s*[:：]?\s*"#,
        options: [.caseInsensitive]
    )
    private static let imagePrefixRx = try? NSRegularExpression(
        pattern: #"^\[(?:image|photo|图片)\](?:\s*[×x]\s*(\d+))?\s*[:：]?\s*"#,
        options: [.caseInsensitive]
    )
    private static let videoPrefixRx = try? NSRegularExpression(
        pattern: #"^\[(?:video|视频)\](?:\s*[×x]\s*(\d+))?\s*[:：]?\s*"#,
        options: [.caseInsensitive]
    )
    private static let filePrefixRx = try? NSRegularExpression(
        pattern: #"^\[(?:file|attachment|文件|附件)\](?:\s*[×x]\s*(\d+))?\s*[:：]?\s*"#,
        options: [.caseInsensitive]
    )
    private static let leadingToneRx = try? NSRegularExpression(
        pattern: #"^(?:\[([\u4e00-\u9fff]{1,6})\](?!\()|\[("# + prosodyWords + #")\](?!\()|\(("# + prosodyWords + #")\))\s*"#,
        options: [.caseInsensitive]
    )

    static func stripLeadingMediaPrefix(_ raw: String) -> (kind: PreviewMediaKind?, count: Int?, rest: String) {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return (nil, nil, "") }
        let ns = trimmed as NSString
        let full = NSRange(location: 0, length: ns.length)

        if let rx = voiceCallPrefixRx, let m = rx.firstMatch(in: trimmed, range: full) {
            let innerRange = m.range(at: 1)
            let inner = innerRange.location != NSNotFound ? ns.substring(with: innerRange).trimmingCharacters(in: .whitespaces) : ""
            let trailing = ns.substring(from: m.range.upperBound).trimmingCharacters(in: .whitespaces)
            let rest = (!inner.isEmpty && !trailing.isEmpty) ? "\(inner) \(trailing)" : (!inner.isEmpty ? inner : trailing)
            return (.voiceCall, nil, rest)
        }

        let specs: [(NSRegularExpression?, PreviewMediaKind)] = [
            (voicePrefixRx, .voice),
            (imagePrefixRx, .image),
            (videoPrefixRx, .video),
            (filePrefixRx, .file),
        ]
        for (rxOpt, kind) in specs {
            if let rx = rxOpt, let m = rx.firstMatch(in: trimmed, range: full) {
                let countRange = m.range(at: 1)
                let countVal = countRange.location != NSNotFound ? Int(ns.substring(with: countRange)) : nil
                let rest = ns.substring(from: m.range.upperBound).trimmingCharacters(in: .whitespaces)
                return (kind, (countVal ?? 0) > 1 ? countVal : nil, rest)
            }
        }
        return (nil, nil, trimmed)
    }

    static func extractLeadingToneTags(_ raw: String, max: Int = 2) -> (tags: [String], rest: String) {
        var tags: [String] = []
        var rest = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let rx = leadingToneRx else { return ([], rest) }
        while tags.count < max, !rest.isEmpty {
            let ns = rest as NSString
            guard let m = rx.firstMatch(in: rest, range: NSRange(location: 0, length: ns.length)) else { break }
            var found = ""
            for g in 1...3 {
                let r = m.range(at: g)
                if r.location != NSNotFound {
                    found = ns.substring(with: r).trimmingCharacters(in: .whitespaces)
                    if !found.isEmpty { break }
                }
            }
            if found.isEmpty { break }
            tags.append(found)
            rest = ns.substring(from: m.range.upperBound).trimmingCharacters(in: .whitespaces)
        }
        return (tags, rest)
    }

    private final class ParsedBox: NSObject {
        let source: String
        let value: ParsedRichPreview
        init(source: String, value: ParsedRichPreview) {
            self.source = source
            self.value = value
        }
    }

    nonisolated(unsafe) private static let parseCache: NSCache<NSString, ParsedBox> = {
        let c = NSCache<NSString, ParsedBox>()
        c.countLimit = 512
        return c
    }()

    public static func parse(_ raw: String) -> ParsedRichPreview {
        let cacheKey: NSString? = raw.utf8.count <= 8_000
            ? "\(raw.utf8.count):\(MarkdownBlockParser.fastHash64(raw))" as NSString
            : nil
        if let cacheKey, let hit = parseCache.object(forKey: cacheKey), hit.source == raw {
            return hit.value
        }
        let stripped = stripLeadingMediaPrefix(raw)
        let normalizedPre = PreviewMarkdownRegexCache.apply(PreviewMarkdownRegexCache.preStripSpecs, to: stripped.rest)
        let (tones, bodyRaw) = extractLeadingToneTags(normalizedPre)
        let parsed = ParsedRichPreview(
            mediaKind: stripped.kind,
            mediaCount: stripped.count,
            toneTags: tones,
            body: bodyRaw.normalizedRichPreviewMarkdown
        )
        if let cacheKey {
            parseCache.setObject(ParsedBox(source: raw, value: parsed), forKey: cacheKey)
        }
        return parsed
    }
}

private enum PreviewMarkdownRegexCache {
    static let preStripSpecs: [(NSRegularExpression, String)] = {
        let patterns: [(String, String)] = [
            (#"(?is)<think>.*?(?:</think>|$)"#, " "),
            (#"(?i)<br\s*/?>"#, " "),
        ]
        return patterns.compactMap { p, t in
            guard let rx = try? NSRegularExpression(pattern: p) else { return nil }
            return (rx, t)
        }
    }()

    static let richSpecs: [(NSRegularExpression, String)] = {
        let patterns: [(String, String)] = [
            (#"(?is)<think>.*?(?:</think>|$)"#, " "),
            (#"(?i)<br\s*/?>"#, " "),
            (#"```[^\n]*\n?|```"#, " "),
            (#"!\[([^\]]*)\]\([^)]*\)"#, "$1"),
            (#"!\[([^\]]*)\]\([^)\n]*$"#, "$1"),
            (#"\[([^\]]+)\]\([^)]*\)"#, "$1"),
            (#"\[([^\]]+)\]\([^)\n]*$"#, "$1"),
            (#"(?m)^\s{0,3}(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)"#, ""),
            (#"\s+"#, " "),
        ]
        return patterns.compactMap { p, t in
            guard let rx = try? NSRegularExpression(pattern: p) else { return nil }
            return (rx, t)
        }
    }()

    static func apply(_ specs: [(NSRegularExpression, String)], to input: String) -> String {
        var out = input
        for (rx, template) in specs {
            let range = NSRange(out.startIndex..., in: out)
            out = rx.stringByReplacingMatches(in: out, options: [], range: range, withTemplate: template)
        }
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }
}

extension String {
    public var singleLine: String {
        split(whereSeparator: { $0.isNewline }).joined(separator: " ")
            .trimmingCharacters(in: .whitespaces)
    }

    public var normalizedRichPreviewMarkdown: String {
        if isEmpty { return "" }
        var text = PreviewMarkdownRegexCache.apply(PreviewMarkdownRegexCache.richSpecs, to: self)

        func balance(_ input: String, marker: String) -> String {
            var count = 0
            var searchStart = input.startIndex
            while let range = input.range(of: marker, range: searchStart..<input.endIndex) {
                count += 1
                searchStart = range.upperBound
            }
            guard count % 2 == 1 else { return input }
            if input.hasSuffix(marker) {
                return String(input.dropLast(marker.count)).trimmingCharacters(in: .whitespaces)
            }
            return input + marker
        }

        func balanceDoubleUnderscore(_ input: String) -> String {
            let chars = Array(input)
            func isWordOrUnderscore(_ ch: Character?) -> Bool {
                guard let ch else { return false }
                return ch.isLetter || ch.isNumber || ch == "_"
            }
            var open = false
            var openIdx = -1
            var i = 0
            while i < chars.count {
                if chars[i] != "_" {
                    i += 1
                    continue
                }
                var runEnd = i
                while runEnd < chars.count && chars[runEnd] == "_" {
                    runEnd += 1
                }
                if runEnd - i == 2 {
                    let prev: Character? = i > 0 ? chars[i - 1] : nil
                    let next: Character? = i + 2 < chars.count ? chars[i + 2] : nil
                    if !open && !isWordOrUnderscore(prev), let next, !next.isWhitespace, next != "_" {
                        open = true
                        openIdx = i
                    } else if open, let prev, !prev.isWhitespace, prev != "_", !isWordOrUnderscore(next) {
                        open = false
                        openIdx = -1
                    }
                }
                i = runEnd
            }
            guard open else { return input }
            if openIdx == chars.count - 2 {
                return String(input.dropLast(2)).trimmingCharacters(in: .whitespaces)
            }
            return input + "__"
        }

        func balanceSingleAsterisk(_ input: String) -> String {
            let chars = Array(input)
            var positions: [Int] = []
            for i in chars.indices where chars[i] == "*" {
                let prev: Character? = i > 0 ? chars[i - 1] : nil
                let next: Character? = i + 1 < chars.count ? chars[i + 1] : nil
                if prev == "*" || next == "*" { continue }
                positions.append(i)
            }
            guard positions.count % 2 == 1, let lastIdx = positions.last else { return input }
            let prev: Character? = lastIdx > 0 ? chars[lastIdx - 1] : nil
            let next: Character? = lastIdx + 1 < chars.count ? chars[lastIdx + 1] : nil
            let prevWs = prev?.isWhitespace ?? true
            let nextWs = next?.isWhitespace ?? true
            if prevWs && nextWs { return input }
            if lastIdx == chars.count - 1 {
                return String(chars.dropLast()).trimmingCharacters(in: .whitespaces)
            }
            if prevWs && !nextWs {
                return input + "*"
            }
            return input
        }

        text = balance(text, marker: "`")
        text = balance(text, marker: "**")
        text = balanceDoubleUnderscore(text)
        text = balance(text, marker: "~~")
        text = balanceSingleAsterisk(text)
        return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    public var strippedMarkdownPreview: String {
        if isEmpty { return "" }
        return TranscriptNormaliser.formatNotificationBody(self)
    }
}

// MARK: - Host settings (§2.3)

public struct SidebarSection: Sendable, Hashable, Codable, Identifiable {
    public var id: String
    public var name: String
    public var title: String
    public var agentIds: [String]
    public var collapsed: Bool

    public init(id: String, name: String, agentIds: [String], title: String = "", collapsed: Bool = false) {
        self.id = id
        self.name = name
        self.title = title
        self.agentIds = agentIds
        self.collapsed = collapsed
    }

    public var displayTitle: String {
        let raw = title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? name : title
        return Self.normalizeTitle(raw)
    }

    /// Normalizes a section title to single-line trimmed text capped at 32 characters (zero folder-icon metadata).
    public static func normalizeTitle(_ raw: String) -> String {
        var cleanedScalars = String.UnicodeScalarView()
        for scalar in raw.unicodeScalars {
            let v = scalar.value
            if (v <= 0x1F) || (v >= 0x7F && v <= 0x9F) {
                cleanedScalars.append(UnicodeScalar(0x20)!)
            } else {
                cleanedScalars.append(scalar)
            }
        }
        let collapsed = String(cleanedScalars)
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if collapsed.count > 32 {
            return String(collapsed.prefix(32)).trimmingCharacters(in: .whitespaces)
        }
        return collapsed
    }

    enum CodingKeys: String, CodingKey {
        case id, name, title, agentIds, collapsed
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        agentIds = try c.decodeIfPresent([String].self, forKey: .agentIds) ?? []
        collapsed = try c.decodeIfPresent(Bool.self, forKey: .collapsed) ?? false
    }
}

public struct HostSettings: Sendable, Hashable {
    public var raw: JSONValue

    public init(raw: JSONValue = .object([:])) { self.raw = raw }

    public var pinnedAgentIds: [String] { raw["pinnedAgentIds"]?.array?.compactMap(\.string) ?? [] }
    public var notificationsEnabled: Bool { raw.value(at: "notifications.isEnabled")?.bool ?? false }
    /// True only when the Host explicitly reports notifications off (a missing key is not "muted").
    public var notificationsMuted: Bool { raw.value(at: "notifications.isEnabled")?.bool == false }
    public var autoReviewEnabled: Bool { raw.value(at: "autoReviewInstructions.isEnabled")?.bool ?? false }
    public var localToolPermission: String { raw["localToolPermission"]?.string ?? "ask" }
    public var localToolPermissionByMachineId: [String: String] {
        guard let obj = raw["localToolPermissionByMachineId"]?.object else { return [:] }
        var out: [String: String] = [:]
        for (k, v) in obj {
            if let s = v.string { out[k] = s }
        }
        return out
    }
    public var highRiskCommandApprovalEnabled: Bool { raw["highRiskCommandApprovalEnabled"]?.bool ?? true }
    public var userTimeZone: String? { raw["userTimeZone"]?.string }
    public var userTimeZoneOverride: Bool { raw["userTimeZoneOverride"]?.bool ?? false }
    public var defaultBotAvatarStyle: BotAvatarStyle { BotAvatarStyle.from(id: raw["defaultBotAvatarStyle"]?.string) }
    public var collapsedSectionIds: [String] { raw["collapsedSectionIds"]?.array?.compactMap(\.string) ?? [] }
    public var hapticFeedbackEnabled: Bool { raw["hapticFeedbackEnabled"]?.bool ?? true }
    public var botColorInChatEnabled: Bool { raw["botColorInChatEnabled"]?.bool ?? false }
    public var streamingReplies: Bool { raw["streamingReplies"]?.bool ?? false }
    public var notificationSound: String { raw["notificationSound"]?.text ?? "ping-1-open-blip" }
    public var playNotificationSound: Bool { raw["playNotificationSound"]?.bool ?? true }
    public var mainAgentId: String? { raw["mainAgentId"]?.text }
    public var sidebarSections: [SidebarSection] {
        raw["sidebarSections"]?.array?.compactMap { s in
            guard let id = s["id"]?.string else { return nil }
            let rawName = s["name"]?.string ?? ""
            let rawTitle = s["title"]?.string ?? ""
            let effectiveName = rawName.isEmpty ? (rawTitle.isEmpty ? id : rawTitle) : rawName
            return SidebarSection(
                id: id,
                name: effectiveName,
                agentIds: s["agentIds"]?.array?.compactMap(\.string) ?? [],
                title: rawTitle,
                collapsed: s["collapsed"]?.bool ?? false
            )
        } ?? []
    }
}

// MARK: - Sign In / Connect (§1.2)

public struct PairRequest: Sendable, Codable, Equatable {
    public var deviceName: String
    public var platform: String = "ios"
    public var clientKind: String = "ios"
    public var clientDeviceId: String
    public var bundleId: String = "dev.rokbot.app"
    public var appVersion: String = "0.1.0"
    public var username: String
    public var password: String

    public init(deviceName: String, clientDeviceId: String, username: String, password: String) {
        self.deviceName = String(deviceName.prefix(80))
        self.clientDeviceId = clientDeviceId
        self.username = username.trimmingCharacters(in: .whitespacesAndNewlines)
        self.password = password
    }
}

public struct PairUser: Sendable, Codable, Hashable {
    public var id: String?
    public var username: String?
    public var displayName: String?
    public var role: String?
}

public struct TailcatClientSummary: Sendable, Codable, Equatable, Hashable {
    public var enabled: Bool
    public var link: String?
    public var state: String?
    public var external: Bool?

    public init(enabled: Bool = false, link: String? = nil, state: String? = nil, external: Bool? = nil) {
        self.enabled = enabled
        self.link = link
        self.state = state
        self.external = external
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.enabled = (try c.decodeIfPresent(Bool.self, forKey: .enabled)) ?? false
        self.link = try c.decodeIfPresent(String.self, forKey: .link)
        self.state = try c.decodeIfPresent(String.self, forKey: .state)
        self.external = try c.decodeIfPresent(Bool.self, forKey: .external)
    }
}

public struct PairResponse: Sendable, Codable, Hashable {
    public var deviceId: String
    public var token: String
    public var gatewayUrl: String
    public var notificationUrl: String?
    public var user: PairUser?
    public var tailcatLink: String?
    public var tailcat: TailcatClientSummary?

    public init(
        deviceId: String,
        token: String,
        gatewayUrl: String = "",
        notificationUrl: String? = nil,
        user: PairUser? = nil,
        tailcatLink: String? = nil,
        tailcat: TailcatClientSummary? = nil
    ) {
        self.deviceId = deviceId
        self.token = token
        self.gatewayUrl = gatewayUrl
        self.notificationUrl = notificationUrl
        self.user = user
        self.tailcatLink = tailcatLink
        self.tailcat = tailcat
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        self.deviceId = try container.decode(String.self, forKey: .deviceId)
        self.token = try container.decode(String.self, forKey: .token)
        self.gatewayUrl = (try container.decodeIfPresent(String.self, forKey: .gatewayUrl)) ?? ""
        self.notificationUrl = try container.decodeIfPresent(String.self, forKey: .notificationUrl)
        self.user = try container.decodeIfPresent(PairUser.self, forKey: .user)
        self.tailcatLink = try container.decodeIfPresent(String.self, forKey: .tailcatLink)
        self.tailcat = try container.decodeIfPresent(TailcatClientSummary.self, forKey: .tailcat)
    }
}

/// What the app persists (non-secret part) about a paired Host.
public struct HostProfile: Sendable, Codable, Hashable {
    public var gatewayUrl: String
    public var deviceId: String
    public var user: PairUser?
    public var pairedAt: Double
    public var tailcatLink: String?
    public var preferTailcat: Bool

    public init(
        gatewayUrl: String,
        deviceId: String,
        user: PairUser?,
        pairedAt: Double = Date().timeIntervalSince1970 * 1000,
        tailcatLink: String? = nil,
        preferTailcat: Bool = true
    ) {
        self.gatewayUrl = gatewayUrl
        self.deviceId = deviceId
        self.user = user
        self.pairedAt = pairedAt
        self.tailcatLink = tailcatLink
        self.preferTailcat = preferTailcat
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.gatewayUrl = try c.decode(String.self, forKey: .gatewayUrl)
        self.deviceId = try c.decode(String.self, forKey: .deviceId)
        self.user = try c.decodeIfPresent(PairUser.self, forKey: .user)
        self.pairedAt = (try c.decodeIfPresent(Double.self, forKey: .pairedAt)) ?? (Date().timeIntervalSince1970 * 1000)
        self.tailcatLink = try c.decodeIfPresent(String.self, forKey: .tailcatLink)
        self.preferTailcat = (try c.decodeIfPresent(Bool.self, forKey: .preferTailcat)) ?? true
    }

    /// `sha256(gatewayUrl + deviceId + ":" + userKey)[:16]` when user identity is present so
    /// multiple accounts on the same Host never share persisted cache keys.
    public var hostId: String {
        let userKey = user?.id ?? user?.username ?? ""
        let raw = userKey.isEmpty ? (gatewayUrl + deviceId) : (gatewayUrl + deviceId + ":" + userKey)
        return Hashing.sha256Hex(raw).prefix(16).description
    }
}

// MARK: - Misc shapes

public struct DeletableMessage: Sendable, Hashable, Identifiable {
    public var id: String
    public var kind: String
    public var role: String
    public var text: String
    public var timestampMs: Double
    public var senderName: String?

    public init?(json: JSONValue) {
        guard let id = json["id"]?.string else { return nil }
        self.id = id
        kind = json["kind"]?.string ?? "message"
        role = json["role"]?.string ?? "assistant"
        text = json["text"]?.string ?? "[消息]"
        timestampMs = json["timestampMs"]?.double ?? 0
        senderName = json["senderName"]?.string
    }
}

public struct ForeverBoxStatus: Sendable, Hashable {
    public var state: String
    public var vncUrl: String?

    public init(json: JSONValue) {
        state = json["state"]?.string ?? "stopped"
        vncUrl = json["vncUrl"]?.text
    }

    public init(state: String, vncUrl: String?) {
        self.state = state
        self.vncUrl = vncUrl
    }
}

public struct SearchCoverage: Sendable, Hashable, Codable {
    public var kind: String
    public var continuation: String?
    public var scannedUntilMs: Double?

    public init(kind: String = "complete", continuation: String? = nil, scannedUntilMs: Double? = nil) {
        self.kind = kind
        self.continuation = continuation
        self.scannedUntilMs = scannedUntilMs
    }

    public init?(json: JSONValue) {
        guard !json.isNull, json.object != nil else { return nil }
        self.kind = json["kind"]?.string ?? "complete"
        self.continuation = json["continuation"]?.text
        self.scannedUntilMs = json["scannedUntilMs"]?.double
    }
}

public struct MatchedBotSummary: Sendable, Hashable, Codable, Identifiable {
    public var id: String { agentId }
    public var agentId: String
    public var name: String
    public var title: String
    public var description: String
    public var avatarUrl: String?
    public var avatarShape: String?
    public var avatarColor: String?
    public var avatarStyle: String?
    public var isGroup: Bool
    public var updatedAtMs: Double

    public init(
        agentId: String,
        name: String = "",
        title: String = "",
        description: String = "",
        avatarUrl: String? = nil,
        avatarShape: String? = nil,
        avatarColor: String? = nil,
        avatarStyle: String? = nil,
        isGroup: Bool = false,
        updatedAtMs: Double = 0
    ) {
        self.agentId = agentId
        self.name = name
        self.title = title
        self.description = description
        self.avatarUrl = avatarUrl
        self.avatarShape = avatarShape
        self.avatarColor = avatarColor
        self.avatarStyle = avatarStyle
        self.isGroup = isGroup
        self.updatedAtMs = updatedAtMs
    }

    public init?(json: JSONValue) {
        guard let aid = json["agentId"]?.text ?? json["id"]?.text, !aid.isEmpty else { return nil }
        self.init(
            agentId: aid,
            name: json["name"]?.string ?? aid,
            title: json["title"]?.string ?? "",
            description: json["description"]?.string ?? "",
            avatarUrl: json["avatarUrl"]?.text,
            avatarShape: json["avatarShape"]?.text,
            avatarColor: json["avatarColor"]?.text,
            avatarStyle: json["avatarStyle"]?.text,
            isGroup: json["isGroup"]?.bool ?? false,
            updatedAtMs: json["updatedAtMs"]?.double ?? 0
        )
    }

    enum CodingKeys: String, CodingKey {
        case agentId, id, name, title, description, avatarUrl, avatarShape, avatarColor, avatarStyle, isGroup, updatedAtMs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        agentId = try c.decodeIfPresent(String.self, forKey: .agentId) ?? (try c.decodeIfPresent(String.self, forKey: .id)) ?? ""
        name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? ""
        description = try c.decodeIfPresent(String.self, forKey: .description) ?? ""
        avatarUrl = try c.decodeIfPresent(String.self, forKey: .avatarUrl)
        avatarShape = try c.decodeIfPresent(String.self, forKey: .avatarShape)
        avatarColor = try c.decodeIfPresent(String.self, forKey: .avatarColor)
        avatarStyle = try c.decodeIfPresent(String.self, forKey: .avatarStyle)
        isGroup = try c.decodeIfPresent(Bool.self, forKey: .isGroup) ?? false
        updatedAtMs = try c.decodeIfPresent(Double.self, forKey: .updatedAtMs) ?? 0
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(agentId, forKey: .agentId)
        try c.encode(name, forKey: .name)
        try c.encode(title, forKey: .title)
        try c.encode(description, forKey: .description)
        try c.encodeIfPresent(avatarUrl, forKey: .avatarUrl)
        try c.encodeIfPresent(avatarShape, forKey: .avatarShape)
        try c.encodeIfPresent(avatarColor, forKey: .avatarColor)
        try c.encodeIfPresent(avatarStyle, forKey: .avatarStyle)
        try c.encode(isGroup, forKey: .isGroup)
        try c.encode(updatedAtMs, forKey: .updatedAtMs)
    }
}

public struct SearchHit: Sendable, Hashable, Identifiable, Codable {
    public var agentId: String
    public var entryId: String?
    public var snippet: String
    public var timestampMs: Double
    public var timestamp: Double
    public var role: String?
    public var seq: Double?
    public var agentName: String?
    public var kind: String?
    public var matchStart: Int?
    public var matchEnd: Int?

    public var effectiveTimestampMs: Double {
        timestampMs > 0 ? timestampMs : timestamp
    }

    public var id: String {
        agentId + ":" + (entryId ?? seq.map { String(Int($0)) } ?? String(snippet.hashValue))
    }

    public init(
        agentId: String,
        entryId: String? = nil,
        snippet: String = "",
        timestampMs: Double = 0,
        timestamp: Double = 0,
        role: String? = nil,
        seq: Double? = nil,
        agentName: String? = nil,
        kind: String? = nil,
        matchStart: Int? = nil,
        matchEnd: Int? = nil
    ) {
        self.agentId = agentId
        self.entryId = entryId
        self.snippet = snippet
        self.timestampMs = timestampMs > 0 ? timestampMs : timestamp
        self.timestamp = timestamp > 0 ? timestamp : timestampMs
        self.role = role
        self.seq = seq
        self.agentName = agentName
        self.kind = kind
        self.matchStart = matchStart
        self.matchEnd = matchEnd
    }

    public init?(json: JSONValue, fallbackAgentId: String? = nil) {
        let aid = json["agentId"]?.text ?? fallbackAgentId ?? ""
        if aid.isEmpty && json["entryId"]?.text == nil && json["snippet"]?.string == nil { return nil }
        let tsMs = json["timestampMs"]?.double ?? 0
        let ts = json["timestamp"]?.double ?? 0
        self.init(
            agentId: aid,
            entryId: json["entryId"]?.text,
            snippet: json["snippet"]?.string ?? "",
            timestampMs: tsMs,
            timestamp: ts,
            role: json["role"]?.text,
            seq: json["seq"]?.double,
            agentName: json["agentName"]?.text,
            kind: json["kind"]?.text,
            matchStart: json["matchStart"]?.int,
            matchEnd: json["matchEnd"]?.int
        )
    }

    enum CodingKeys: String, CodingKey {
        case agentId, entryId, snippet, timestampMs, timestamp, role, seq, agentName, kind, matchStart, matchEnd
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let tsMs = try c.decodeIfPresent(Double.self, forKey: .timestampMs) ?? 0
        let ts = try c.decodeIfPresent(Double.self, forKey: .timestamp) ?? 0
        self.init(
            agentId: try c.decodeIfPresent(String.self, forKey: .agentId) ?? "",
            entryId: try c.decodeIfPresent(String.self, forKey: .entryId),
            snippet: try c.decodeIfPresent(String.self, forKey: .snippet) ?? "",
            timestampMs: tsMs,
            timestamp: ts,
            role: try c.decodeIfPresent(String.self, forKey: .role),
            seq: try c.decodeIfPresent(Double.self, forKey: .seq),
            agentName: try c.decodeIfPresent(String.self, forKey: .agentName),
            kind: try c.decodeIfPresent(String.self, forKey: .kind),
            matchStart: try c.decodeIfPresent(Int.self, forKey: .matchStart),
            matchEnd: try c.decodeIfPresent(Int.self, forKey: .matchEnd)
        )
    }
}

public typealias SearchAgentHit = SearchHit

public struct SearchAgentsResponse: Sendable, Hashable, Codable {
    public var items: [SearchAgentHit]
    public var matches: [SearchAgentHit]
    public var bots: [MatchedBotSummary]
    public var coverage: SearchCoverage?
    public var continuation: String?
    public var nextCursor: String?

    public var resolvedMatches: [SearchAgentHit] {
        matches.isEmpty ? items : matches
    }

    public var effectiveContinuation: String? {
        coverage?.continuation ?? continuation ?? nextCursor
    }

    public init(
        items: [SearchAgentHit] = [],
        matches: [SearchAgentHit] = [],
        bots: [MatchedBotSummary] = [],
        coverage: SearchCoverage? = nil,
        continuation: String? = nil,
        nextCursor: String? = nil
    ) {
        self.items = items
        self.matches = matches
        self.bots = bots
        self.coverage = coverage
        self.continuation = continuation
        self.nextCursor = nextCursor
    }

    public func normalized() -> SearchAgentsResponse {
        let merged = matches.isEmpty ? items : matches
        return SearchAgentsResponse(
            items: merged,
            matches: merged,
            bots: bots,
            coverage: coverage,
            continuation: continuation,
            nextCursor: nextCursor
        )
    }

    public init(json: JSONValue) {
        let parsedItems = (json["items"]?.array ?? []).compactMap { SearchAgentHit(json: $0) }
        let parsedMatches = (json["matches"]?.array ?? []).compactMap { SearchAgentHit(json: $0) }
        let parsedBots = (json["bots"]?.array ?? []).compactMap { MatchedBotSummary(json: $0) }
        let merged = parsedMatches.isEmpty ? parsedItems : parsedMatches
        self.init(
            items: merged,
            matches: merged,
            bots: parsedBots,
            coverage: json["coverage"].flatMap(SearchCoverage.init(json:)),
            continuation: json["continuation"]?.text,
            nextCursor: json["nextCursor"]?.text
        )
    }

    enum CodingKeys: String, CodingKey {
        case items, matches, bots, coverage, continuation, nextCursor
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let i = try c.decodeIfPresent([SearchAgentHit].self, forKey: .items) ?? []
        let m = try c.decodeIfPresent([SearchAgentHit].self, forKey: .matches) ?? []
        let b = try c.decodeIfPresent([MatchedBotSummary].self, forKey: .bots) ?? []
        let cov = try c.decodeIfPresent(SearchCoverage.self, forKey: .coverage)
        let cont = try c.decodeIfPresent(String.self, forKey: .continuation)
        let cursor = try c.decodeIfPresent(String.self, forKey: .nextCursor)
        let merged = m.isEmpty ? i : m
        self.init(items: merged, matches: merged, bots: b, coverage: cov, continuation: cont, nextCursor: cursor)
    }
}

public struct SearchMediaHit: Sendable, Hashable, Codable, Identifiable {
    public var agentId: String
    public var entryId: String
    public var path: String
    public var fileName: String
    public var mimeType: String
    public var kind: String
    public var timestampMs: Double
    public var timestamp: Double
    public var agentName: String?

    public var effectiveTimestampMs: Double {
        timestampMs > 0 ? timestampMs : timestamp
    }

    public var id: String {
        "\(agentId):\(entryId):\(path.isEmpty ? fileName : path)"
    }

    public init(
        agentId: String = "",
        entryId: String = "",
        path: String = "",
        fileName: String = "",
        mimeType: String = "",
        kind: String = "",
        timestampMs: Double = 0,
        timestamp: Double = 0,
        agentName: String? = nil
    ) {
        self.agentId = agentId
        self.entryId = entryId
        self.path = path
        self.fileName = fileName
        self.mimeType = mimeType
        self.kind = kind
        self.timestampMs = timestampMs > 0 ? timestampMs : timestamp
        self.timestamp = timestamp > 0 ? timestamp : timestampMs
        self.agentName = agentName
    }

    public init?(json: JSONValue) {
        guard json.object != nil else { return nil }
        let tsMs = json["timestampMs"]?.double ?? 0
        let ts = json["timestamp"]?.double ?? 0
        self.init(
            agentId: json["agentId"]?.string ?? "",
            entryId: json["entryId"]?.string ?? "",
            path: json["path"]?.string ?? "",
            fileName: json["fileName"]?.string ?? json["file_name"]?.string ?? "",
            mimeType: json["mimeType"]?.string ?? json["mime_type"]?.string ?? "",
            kind: json["kind"]?.string ?? "",
            timestampMs: tsMs,
            timestamp: ts,
            agentName: json["agentName"]?.text
        )
    }

    enum CodingKeys: String, CodingKey {
        case agentId, entryId, path, fileName, mimeType, kind, timestampMs, timestamp, agentName
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let tsMs = try c.decodeIfPresent(Double.self, forKey: .timestampMs) ?? 0
        let ts = try c.decodeIfPresent(Double.self, forKey: .timestamp) ?? 0
        self.init(
            agentId: try c.decodeIfPresent(String.self, forKey: .agentId) ?? "",
            entryId: try c.decodeIfPresent(String.self, forKey: .entryId) ?? "",
            path: try c.decodeIfPresent(String.self, forKey: .path) ?? "",
            fileName: try c.decodeIfPresent(String.self, forKey: .fileName) ?? "",
            mimeType: try c.decodeIfPresent(String.self, forKey: .mimeType) ?? "",
            kind: try c.decodeIfPresent(String.self, forKey: .kind) ?? "",
            timestampMs: tsMs,
            timestamp: ts,
            agentName: try c.decodeIfPresent(String.self, forKey: .agentName)
        )
    }
}

public struct SearchMediaResponse: Sendable, Hashable, Codable {
    public var items: [SearchMediaHit]
    public var matches: [SearchMediaHit]
    public var nextCursor: String?
    public var continuation: String?
    public var coverage: SearchCoverage?

    public var resolvedMatches: [SearchMediaHit] {
        matches.isEmpty ? items : matches
    }

    public var effectiveContinuation: String? {
        coverage?.continuation ?? continuation ?? nextCursor
    }

    public init(
        items: [SearchMediaHit] = [],
        matches: [SearchMediaHit] = [],
        nextCursor: String? = nil,
        continuation: String? = nil,
        coverage: SearchCoverage? = nil
    ) {
        self.items = items
        self.matches = matches
        self.nextCursor = nextCursor
        self.continuation = continuation
        self.coverage = coverage
    }

    public func normalized() -> SearchMediaResponse {
        let merged = matches.isEmpty ? items : matches
        return SearchMediaResponse(items: merged, matches: merged, nextCursor: nextCursor, continuation: continuation, coverage: coverage)
    }

    public init(json: JSONValue) {
        let i = (json["items"]?.array ?? []).compactMap(SearchMediaHit.init(json:))
        let m = (json["matches"]?.array ?? []).compactMap(SearchMediaHit.init(json:))
        let merged = m.isEmpty ? i : m
        self.init(
            items: merged,
            matches: merged,
            nextCursor: json["nextCursor"]?.text,
            continuation: json["continuation"]?.text,
            coverage: json["coverage"].flatMap(SearchCoverage.init(json:))
        )
    }

    enum CodingKeys: String, CodingKey {
        case items, matches, nextCursor, continuation, coverage
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let i = try c.decodeIfPresent([SearchMediaHit].self, forKey: .items) ?? []
        let m = try c.decodeIfPresent([SearchMediaHit].self, forKey: .matches) ?? []
        let merged = m.isEmpty ? i : m
        self.init(
            items: merged,
            matches: merged,
            nextCursor: try c.decodeIfPresent(String.self, forKey: .nextCursor),
            continuation: try c.decodeIfPresent(String.self, forKey: .continuation),
            coverage: try c.decodeIfPresent(SearchCoverage.self, forKey: .coverage)
        )
    }
}

public struct SearchConversationHit: Sendable, Hashable, Codable, Identifiable {
    public var id: String { entryId.isEmpty ? "\(seq ?? 0):\(snippet.hashValue)" : entryId }
    public var entryId: String
    public var snippet: String
    public var timestampMs: Double
    public var timestamp: Double
    public var role: String?
    public var seq: Double?
    public var agentName: String?
    public var matchStart: Int?
    public var matchEnd: Int?

    public var effectiveTimestampMs: Double {
        timestampMs > 0 ? timestampMs : timestamp
    }

    public init(
        entryId: String = "",
        snippet: String = "",
        timestampMs: Double = 0,
        timestamp: Double = 0,
        role: String? = nil,
        seq: Double? = nil,
        agentName: String? = nil,
        matchStart: Int? = nil,
        matchEnd: Int? = nil
    ) {
        self.entryId = entryId
        self.snippet = snippet
        self.timestampMs = timestampMs > 0 ? timestampMs : timestamp
        self.timestamp = timestamp > 0 ? timestamp : timestampMs
        self.role = role
        self.seq = seq
        self.agentName = agentName
        self.matchStart = matchStart
        self.matchEnd = matchEnd
    }

    public init?(json: JSONValue) {
        guard json.object != nil else { return nil }
        let tsMs = json["timestampMs"]?.double ?? 0
        let ts = json["timestamp"]?.double ?? 0
        self.init(
            entryId: json["entryId"]?.string ?? "",
            snippet: json["snippet"]?.string ?? "",
            timestampMs: tsMs,
            timestamp: ts,
            role: json["role"]?.text,
            seq: json["seq"]?.double,
            agentName: json["agentName"]?.text,
            matchStart: json["matchStart"]?.int,
            matchEnd: json["matchEnd"]?.int
        )
    }

    enum CodingKeys: String, CodingKey {
        case entryId, snippet, timestampMs, timestamp, role, seq, agentName, matchStart, matchEnd
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let tsMs = try c.decodeIfPresent(Double.self, forKey: .timestampMs) ?? 0
        let ts = try c.decodeIfPresent(Double.self, forKey: .timestamp) ?? 0
        self.init(
            entryId: try c.decodeIfPresent(String.self, forKey: .entryId) ?? "",
            snippet: try c.decodeIfPresent(String.self, forKey: .snippet) ?? "",
            timestampMs: tsMs,
            timestamp: ts,
            role: try c.decodeIfPresent(String.self, forKey: .role),
            seq: try c.decodeIfPresent(Double.self, forKey: .seq),
            agentName: try c.decodeIfPresent(String.self, forKey: .agentName),
            matchStart: try c.decodeIfPresent(Int.self, forKey: .matchStart),
            matchEnd: try c.decodeIfPresent(Int.self, forKey: .matchEnd)
        )
    }
}

public struct SearchConversationResponse: Sendable, Hashable, Codable {
    public var items: [SearchConversationHit]
    public var matches: [SearchConversationHit]
    public var isComplete: Bool
    public var nextBeforeSeq: Double?
    public var continuation: String?
    public var coverage: SearchCoverage?

    public var resolvedMatches: [SearchConversationHit] {
        matches.isEmpty ? items : matches
    }

    public var effectiveContinuation: String? {
        coverage?.continuation ?? continuation
    }

    public init(
        items: [SearchConversationHit] = [],
        matches: [SearchConversationHit] = [],
        isComplete: Bool = true,
        nextBeforeSeq: Double? = nil,
        continuation: String? = nil,
        coverage: SearchCoverage? = nil
    ) {
        self.items = items
        self.matches = matches
        self.isComplete = isComplete
        self.nextBeforeSeq = nextBeforeSeq
        self.continuation = continuation
        self.coverage = coverage
    }

    public func normalized() -> SearchConversationResponse {
        let merged = matches.isEmpty ? items : matches
        return SearchConversationResponse(
            items: merged,
            matches: merged,
            isComplete: isComplete,
            nextBeforeSeq: nextBeforeSeq,
            continuation: continuation,
            coverage: coverage
        )
    }

    public init(json: JSONValue) {
        let i = (json["items"]?.array ?? []).compactMap(SearchConversationHit.init(json:))
        let m = (json["matches"]?.array ?? []).compactMap(SearchConversationHit.init(json:))
        let merged = m.isEmpty ? i : m
        self.init(
            items: merged,
            matches: merged,
            isComplete: json["isComplete"]?.bool ?? true,
            nextBeforeSeq: json["nextBeforeSeq"]?.double,
            continuation: json["continuation"]?.text,
            coverage: json["coverage"].flatMap(SearchCoverage.init(json:))
        )
    }

    enum CodingKeys: String, CodingKey {
        case items, matches, isComplete, nextBeforeSeq, continuation, coverage
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let i = try c.decodeIfPresent([SearchConversationHit].self, forKey: .items) ?? []
        let m = try c.decodeIfPresent([SearchConversationHit].self, forKey: .matches) ?? []
        let merged = m.isEmpty ? i : m
        self.init(
            items: merged,
            matches: merged,
            isComplete: try c.decodeIfPresent(Bool.self, forKey: .isComplete) ?? true,
            nextBeforeSeq: try c.decodeIfPresent(Double.self, forKey: .nextBeforeSeq),
            continuation: try c.decodeIfPresent(String.self, forKey: .continuation),
            coverage: try c.decodeIfPresent(SearchCoverage.self, forKey: .coverage)
        )
    }
}

public struct HostNotification: Sendable, Hashable, Identifiable {
    public var id: String
    public var type: String
    public var agentId: String?
    public var title: String
    public var body: String
    public var createdAt: String?
    public var deepLink: String?
    public var read: Bool?

    public var createdAtMs: Double? {
        guard let raw = createdAt?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        if let numeric = Double(raw) {
            return numeric > 1_000_000_000_000 ? numeric : numeric * 1000
        }
        return FlexibleTimestamp.parseEpochMsShared(from: raw)
    }

    public init(
        id: String,
        type: String = "reply",
        agentId: String? = nil,
        title: String = "",
        body: String = "",
        createdAt: String? = nil,
        deepLink: String? = nil,
        read: Bool? = nil
    ) {
        self.id = id
        self.type = type
        self.agentId = agentId
        self.title = title
        self.body = body
        self.createdAt = createdAt
        self.deepLink = deepLink
        self.read = read
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.string else { return nil }
        self.id = id
        type = json["type"]?.string ?? "reply"
        agentId = json["agentId"]?.string
        title = json["title"]?.string ?? ""
        body = json["body"]?.string ?? ""
        createdAt = json["createdAt"]?.string ?? json["createdAtIso"]?.string
        deepLink = json["deepLink"]?.text
        read = json["read"]?.bool
    }
}

public struct WeatherForecastItem: Sendable, Hashable, Identifiable {
    public var id: String { "\(day)-\(condition)-\(high ?? "")-\(low ?? "")" }
    public var day: String
    public var condition: String
    public var high: String?
    public var low: String?

    public init(day: String, condition: String, high: String? = nil, low: String? = nil) {
        self.day = day
        self.condition = condition
        self.high = high
        self.low = low
    }
}

public struct WeatherCardData: Sendable, Equatable {
    public var location: String
    public var condition: String
    public var currentTemp: String
    public var highTemp: String?
    public var lowTemp: String?
    public var unit: String
    public var humidity: String?
    public var wind: String?
    public var forecast: [WeatherForecastItem]

    public init(
        location: String,
        condition: String,
        currentTemp: String,
        highTemp: String? = nil,
        lowTemp: String? = nil,
        unit: String = "°C",
        humidity: String? = nil,
        wind: String? = nil,
        forecast: [WeatherForecastItem] = []
    ) {
        self.location = location
        self.condition = condition
        self.currentTemp = currentTemp
        self.highTemp = highTemp
        self.lowTemp = lowTemp
        self.unit = unit
        self.humidity = humidity
        self.wind = wind
        self.forecast = forecast
    }

    private static func formatNumOrText(_ v: JSONValue?) -> String? {
        guard let v else { return nil }
        if let s = v.string?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty { return s }
        if let n = v.double {
            return abs(n.rounded() - n) < 0.05 ? "\(Int(n.rounded()))" : String(format: "%.1f", n)
        }
        return nil
    }

    public static func fromJSON(_ json: JSONValue) -> WeatherCardData? {
        let candidate = json["weather"] ?? json["data"] ?? json
        guard let obj = candidate.object else { return nil }
        let cardType = (obj["card"]?.text ?? obj["type"]?.text ?? "").lowercased()
        let hasWeatherMarker = cardType == "weather"
            || json["weather"] != nil
            || (obj["location"] != nil && (obj["temperature"] != nil || obj["current"] != nil || obj["temp"] != nil || obj["condition"] != nil))
        guard hasWeatherMarker else { return nil }

        let tempNode = obj["temperature"]?.object != nil ? obj["temperature"]! : candidate
        let rawUnit = (tempNode["unit"]?.text ?? obj["unit"]?.text ?? "C").trimmingCharacters(in: .whitespacesAndNewlines)
        let normalizedUnit: String = {
            let u = rawUnit.uppercased()
            if u == "C" || u == "°C" || u == "CELSIUS" { return "°C" }
            if u == "F" || u == "°F" || u == "FAHRENHEIT" { return "°F" }
            return rawUnit.isEmpty ? "°C" : rawUnit
        }()

        let current = formatNumOrText(tempNode["current"])
            ?? formatNumOrText(obj["currentTemp"])
            ?? formatNumOrText(obj["temp"])
            ?? formatNumOrText(obj["temperature"])
            ?? ""
        let high = formatNumOrText(tempNode["high"]) ?? formatNumOrText(obj["highTemp"]) ?? formatNumOrText(obj["high"])
        let low = formatNumOrText(tempNode["low"]) ?? formatNumOrText(obj["lowTemp"]) ?? formatNumOrText(obj["low"])
        let location = obj["location"]?.text ?? obj["city"]?.text ?? ""
        let condition = obj["condition"]?.text ?? obj["summary"]?.text ?? ""
        guard !location.isEmpty || !current.isEmpty else { return nil }

        let humidity = formatNumOrText(obj["humidity"]).map { $0.contains("%") ? $0 : "\($0)%" }
        let wind = obj["wind"]?.text ?? obj["windSpeed"]?.text
        let forecast: [WeatherForecastItem] = (obj["forecast"]?.array ?? []).compactMap { item in
            let day = item["day"]?.text ?? item["date"]?.text ?? ""
            guard !day.isEmpty else { return nil }
            let cond = item["condition"]?.text ?? ""
            let fHigh = formatNumOrText(item["high"]) ?? formatNumOrText(item["temperature"]?["high"])
            let fLow = formatNumOrText(item["low"]) ?? formatNumOrText(item["temperature"]?["low"])
            return WeatherForecastItem(day: day, condition: cond, high: fHigh, low: fLow)
        }
        return WeatherCardData(
            location: location,
            condition: condition,
            currentTemp: current,
            highTemp: high,
            lowTemp: low,
            unit: normalizedUnit,
            humidity: humidity,
            wind: wind,
            forecast: forecast
        )
    }

    public static func extract(from text: String, raw: JSONValue) -> WeatherCardData? {
        if let direct = fromJSON(raw) { return direct }
        if let msg = raw["message"], let nested = fromJSON(msg) { return nested }
        if let card = raw["card"], let nested = fromJSON(card) { return nested }
        if let trimmed = Optional(text.trimmingCharacters(in: .whitespacesAndNewlines)),
           trimmed.hasPrefix("{"), trimmed.hasSuffix("}"),
           let data = trimmed.data(using: .utf8),
           let parsed = RichCardAliasHelper.decodeJSONValue(data),
           let decoded = fromJSON(parsed) {
            return decoded
        }
        return nil
    }
}

// MARK: - Full Rich Domain Cards Suite (Round 3 Track D1)

public enum RichCardAliasHelper {
    private static let sharedJSONDecoder = JSONDecoder()
    private static let sharedJSONDecoderLock = NSLock()

    static func decodeJSONValue(_ data: Data) -> JSONValue? {
        sharedJSONDecoderLock.lock()
        defer { sharedJSONDecoderLock.unlock() }
        return try? sharedJSONDecoder.decode(JSONValue.self, from: data)
    }
    public static func canonicalType(_ rawType: String) -> String {
        let trimmed = rawType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch trimmed {
        case "weather": return "weather"
        case "calendar-event", "calendar": return "calendar-event"
        case "draft-message", "draft_message": return "draft-message"
        case "finance-quote", "stock", "stock_quote": return "finance-quote"
        case "portfolio", "holdings": return "finance-holdings"
        case "finance-holdings", "finance-transfers", "finance-orders", "finance": return trimmed
        case "receipt": return "order-receipt"
        case "order-receipt", "subscription-receipt", "shipment", "event-ticket", "reservation": return trimmed
        case "places", "travel", "place": return "places"
        case "flights", "flight": return "flights"
        case "hotels", "hotel": return "hotels"
        case "rental-cars", "rental-car", "rental_car": return "rental-cars"
        case "x_post": return "x-post"
        case "x-post", "x-account", "x-chat-thread", "x": return trimmed
        case "mcp-app", "mcp_app": return "mcp-app"
        case "summary", "summary-card", "metrics", "kpi": return "summary"
        case "comparison", "comparison-card", "compare": return "comparison"
        case "steps", "steps-card", "timeline", "checklist": return "steps"
        case "callout", "callout-card", "alert", "note": return "callout"
        case "bento", "bento-card", "blocks": return "bento"
        case "html-card", "html", "html_card", "widget-html", "html-widget": return "html-card"
        case "document-card", "document", "pdf", "pdf-card", "doc-card": return "document-card"
        default: return trimmed
        }
    }

    /// Resolves `(canonicalType, dataObject, envelope)` from raw transcript metadata or JSON message text.
    public static func unwrapCardPayload(from text: String, raw: JSONValue) -> (type: String, data: JSONValue, envelope: JSONValue)? {
        let candidates: [JSONValue] = [
            raw["renderedCard"],
            raw["card"],
            raw["message"]?["renderedCard"],
            raw["message"],
            raw,
        ].compactMap { $0 }

        for candidate in candidates {
            if let resolved = inspectEnvelope(candidate) {
                return resolved
            }
        }

        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("{"), trimmed.hasSuffix("}"),
           let data = trimmed.data(using: .utf8),
           let parsed = Self.decodeJSONValue(data) {
            if let nested = parsed["renderedCard"], let resolved = inspectEnvelope(nested) {
                return resolved
            }
            if let resolved = inspectEnvelope(parsed) {
                return resolved
            }
        }
        return nil
    }

    private static func inspectEnvelope(_ json: JSONValue) -> (type: String, data: JSONValue, envelope: JSONValue)? {
        guard json.object != nil else { return nil }
        let rawType = json["cardType"]?.text
            ?? json["card"]?.text
            ?? json["type"]?.text
            ?? ""
        let canonical = canonicalType(rawType)
        guard !canonical.isEmpty else { return nil }
        let data = json["data"]?.object != nil ? json["data"]! : json
        return (canonical, data, json)
    }

    public static func firstArray(in json: JSONValue, keys: [String]) -> [JSONValue] {
        for key in keys {
            if let arr = json[key]?.array, !arr.isEmpty {
                return arr
            }
        }
        return []
    }

    public static func firstText(in json: JSONValue, keys: [String]) -> String? {
        for key in keys {
            if let text = json[key]?.text, !text.isEmpty {
                return text
            }
        }
        return nil
    }

    public static func stringValue(_ v: JSONValue?) -> String? {
        guard let v else { return nil }
        if let s = v.text, !s.isEmpty { return s }
        if let n = v.double {
            return abs(n.rounded() - n) < 0.005 ? "\(Int(n.rounded()))" : String(format: "%.2f", n)
        }
        return nil
    }
}

public struct CalendarEventCardData: Sendable, Equatable {
    public var title: String
    public var startAt: String
    public var endAt: String?
    public var location: String?
    public var calendarName: String?
    public var attendees: [String]
    public var status: String?
    public var notes: String?
    public var url: String?

    public init(
        title: String,
        startAt: String = "",
        endAt: String? = nil,
        location: String? = nil,
        calendarName: String? = nil,
        attendees: [String] = [],
        status: String? = nil,
        notes: String? = nil,
        url: String? = nil
    ) {
        self.title = title
        self.startAt = startAt
        self.endAt = endAt
        self.location = location
        self.calendarName = calendarName
        self.attendees = attendees
        self.status = status
        self.notes = notes
        self.url = url
    }

    public static func extract(from text: String, raw: JSONValue) -> CalendarEventCardData? {
        guard let (type, data, env) = RichCardAliasHelper.unwrapCardPayload(from: text, raw: raw),
              type == "calendar-event" else { return nil }
        let title = data["title"]?.text ?? env["title"]?.text ?? data["summary"]?.text ?? L10n.t("日程事件", "Calendar Event")
        let startAt = data["startAt"]?.text ?? data["start"]?.text ?? data["startTime"]?.text ?? data["date"]?.text ?? ""
        let endAt = data["endAt"]?.text ?? data["end"]?.text ?? data["endTime"]?.text
        let attendees: [String] = (data["attendees"]?.array ?? []).compactMap { item in
            item.text ?? item["name"]?.text ?? item["email"]?.text
        }
        return CalendarEventCardData(
            title: title,
            startAt: startAt,
            endAt: endAt,
            location: data["location"]?.text,
            calendarName: data["calendar"]?.text ?? data["calendarName"]?.text,
            attendees: attendees,
            status: data["status"]?.text,
            notes: data["notes"]?.text ?? data["description"]?.text,
            url: data["url"]?.text ?? data["link"]?.text
        )
    }
}

public struct DraftMessageCardData: Sendable, Equatable {
    public var title: String
    public var recipient: String
    public var channel: String
    public var subject: String?
    public var body: String
    public var status: String?

    public init(
        title: String = "",
        recipient: String = "",
        channel: String = "Message",
        subject: String? = nil,
        body: String = "",
        status: String? = nil
    ) {
        self.title = title
        self.recipient = recipient
        self.channel = channel
        self.subject = subject
        self.body = body
        self.status = status
    }

    public static func extract(from text: String, raw: JSONValue) -> DraftMessageCardData? {
        guard let (type, data, env) = RichCardAliasHelper.unwrapCardPayload(from: text, raw: raw),
              type == "draft-message" else { return nil }
        let recipient = data["recipient"]?.text ?? data["to"]?.text ?? data["contact"]?.text ?? ""
        let channel = data["channel"]?.text ?? data["platform"]?.text ?? "Message"
        let subject = data["subject"]?.text
        let body = data["body"]?.text ?? data["message"]?.text ?? data["content"]?.text ?? data["draft"]?.text ?? ""
        guard !recipient.isEmpty || !body.isEmpty else { return nil }
        return DraftMessageCardData(
            title: env["title"]?.text ?? L10n.t("消息草稿", "Draft Message"),
            recipient: recipient,
            channel: channel,
            subject: subject,
            body: body,
            status: data["status"]?.text
        )
    }
}

public struct StockQuoteCardData: Sendable, Equatable {
    public var symbol: String
    public var companyName: String
    public var price: String
    public var change: String?
    public var changePercent: String?
    public var isPositive: Bool?
    public var currency: String
    public var marketStatus: String?
    public var high: String?
    public var low: String?
    public var volume: String?
    public var sparkline: [Double]

    public init(
        symbol: String,
        companyName: String = "",
        price: String = "",
        change: String? = nil,
        changePercent: String? = nil,
        isPositive: Bool? = nil,
        currency: String = "$",
        marketStatus: String? = nil,
        high: String? = nil,
        low: String? = nil,
        volume: String? = nil,
        sparkline: [Double] = []
    ) {
        self.symbol = symbol
        self.companyName = companyName
        self.price = price
        self.change = change
        self.changePercent = changePercent
        self.isPositive = isPositive
        self.currency = currency
        self.marketStatus = marketStatus
        self.high = high
        self.low = low
        self.volume = volume
        self.sparkline = sparkline
    }

    public static func extract(from text: String, raw: JSONValue) -> StockQuoteCardData? {
        guard let (type, data, env) = RichCardAliasHelper.unwrapCardPayload(from: text, raw: raw),
              type == "finance-quote" else { return nil }
        let symbol = (data["symbol"]?.text ?? data["ticker"]?.text ?? env["title"]?.text ?? "").uppercased()
        guard !symbol.isEmpty else { return nil }
        let changeNum = data["change"]?.double
        let pctNum = data["changePercent"]?.double ?? data["changePct"]?.double
        let changeStr = RichCardAliasHelper.stringValue(data["change"])
        let pctStr = RichCardAliasHelper.stringValue(data["changePercent"] ?? data["changePct"]).map { $0.contains("%") ? $0 : "\($0)%" }
        let pos: Bool? = changeNum.map { $0 >= 0 } ?? pctNum.map { $0 >= 0 } ?? changeStr.map { !$0.hasPrefix("-") }
        let spark = (data["sparkline"]?.array ?? data["history"]?.array ?? []).compactMap(\.double)
        return StockQuoteCardData(
            symbol: symbol,
            companyName: data["name"]?.text ?? data["companyName"]?.text ?? data["company"]?.text ?? "",
            price: RichCardAliasHelper.stringValue(data["price"] ?? data["last"] ?? data["current"]) ?? "—",
            change: changeStr,
            changePercent: pctStr,
            isPositive: pos,
            currency: data["currency"]?.text ?? "$",
            marketStatus: data["marketStatus"]?.text ?? data["exchange"]?.text,
            high: RichCardAliasHelper.stringValue(data["high"]),
            low: RichCardAliasHelper.stringValue(data["low"]),
            volume: RichCardAliasHelper.stringValue(data["volume"]),
            sparkline: spark
        )
    }
}

public struct PortfolioRowItem: Sendable, Equatable, Identifiable {
    public var id: String { symbol + ":" + name }
    public var symbol: String
    public var name: String
    public var quantity: String?
    public var value: String
    public var changePercent: String?
    public var isPositive: Bool?

    public init(symbol: String, name: String = "", quantity: String? = nil, value: String = "", changePercent: String? = nil, isPositive: Bool? = nil) {
        self.symbol = symbol
        self.name = name
        self.quantity = quantity
        self.value = value
        self.changePercent = changePercent
        self.isPositive = isPositive
    }
}

public struct PortfolioCardData: Sendable, Equatable {
    public var cardType: String
    public var title: String
    public var totalValue: String?
    public var dayChange: String?
    public var isPositive: Bool?
    public var items: [PortfolioRowItem]

    public init(cardType: String = "finance-holdings", title: String, totalValue: String? = nil, dayChange: String? = nil, isPositive: Bool? = nil, items: [PortfolioRowItem] = []) {
        self.cardType = cardType
        self.title = title
        self.totalValue = totalValue
        self.dayChange = dayChange
        self.isPositive = isPositive
        self.items = items
    }

    public static func extract(from text: String, raw: JSONValue) -> PortfolioCardData? {
        guard let (type, data, env) = RichCardAliasHelper.unwrapCardPayload(from: text, raw: raw),
              ["finance-holdings", "finance-transfers", "finance-orders", "finance"].contains(type) else { return nil }
        let rawList = RichCardAliasHelper.firstArray(
            in: data,
            keys: ["holdings", "items", "positions", "transfers", "orders"]
        )
        let items: [PortfolioRowItem] = rawList.compactMap { row in
            let sym = row["symbol"]?.text ?? row["ticker"]?.text ?? row["asset"]?.text ?? row["title"]?.text ?? ""
            guard !sym.isEmpty else { return nil }
            let pctNum = row["changePercent"]?.double ?? row["pnlPercent"]?.double
            let pctStr = RichCardAliasHelper.stringValue(row["changePercent"] ?? row["pnlPercent"]).map { $0.contains("%") ? $0 : "\($0)%" }
            return PortfolioRowItem(
                symbol: sym,
                name: row["name"]?.text ?? row["status"]?.text ?? "",
                quantity: RichCardAliasHelper.stringValue(row["shares"] ?? row["quantity"] ?? row["qty"]),
                value: RichCardAliasHelper.stringValue(row["value"] ?? row["marketValue"] ?? row["amount"]) ?? "—",
                changePercent: pctStr,
                isPositive: pctNum.map { $0 >= 0 } ?? pctStr.map { !$0.hasPrefix("-") }
            )
        }
        let total = RichCardAliasHelper.stringValue(data["totalValue"] ?? data["total"] ?? data["balance"])
        let dayChg = RichCardAliasHelper.stringValue(data["dayChange"] ?? data["change"])
        let title = env["title"]?.text ?? data["title"]?.text ?? L10n.t("资产持仓", "Portfolio")
        guard total != nil || !items.isEmpty else { return nil }
        return PortfolioCardData(
            cardType: type,
            title: title,
            totalValue: total,
            dayChange: dayChg,
            isPositive: dayChg.map { !$0.hasPrefix("-") },
            items: items
        )
    }
}

public struct CommerceLineItem: Sendable, Equatable, Identifiable {
    public var id: String { name + ":" + (price ?? "") }
    public var name: String
    public var quantity: String?
    public var price: String?

    public init(name: String, quantity: String? = nil, price: String? = nil) {
        self.name = name
        self.quantity = quantity
        self.price = price
    }
}

public struct ReceiptCommerceCardData: Sendable, Equatable {
    public var cardType: String
    public var title: String
    public var merchant: String
    public var orderNumber: String?
    public var status: String?
    public var total: String?
    public var dateLabel: String?
    public var trackingNumber: String?
    public var venue: String?
    public var items: [CommerceLineItem]

    public init(
        cardType: String,
        title: String,
        merchant: String = "",
        orderNumber: String? = nil,
        status: String? = nil,
        total: String? = nil,
        dateLabel: String? = nil,
        trackingNumber: String? = nil,
        venue: String? = nil,
        items: [CommerceLineItem] = []
    ) {
        self.cardType = cardType
        self.title = title
        self.merchant = merchant
        self.orderNumber = orderNumber
        self.status = status
        self.total = total
        self.dateLabel = dateLabel
        self.trackingNumber = trackingNumber
        self.venue = venue
        self.items = items
    }

    public static func extract(from text: String, raw: JSONValue) -> ReceiptCommerceCardData? {
        guard let (type, data, env) = RichCardAliasHelper.unwrapCardPayload(from: text, raw: raw),
              ["order-receipt", "subscription-receipt", "shipment", "event-ticket", "reservation"].contains(type) else { return nil }
        let items: [CommerceLineItem] = (data["items"]?.array ?? []).compactMap { row in
            let name = row["name"]?.text ?? row["title"]?.text ?? ""
            guard !name.isEmpty else { return nil }
            return CommerceLineItem(
                name: name,
                quantity: RichCardAliasHelper.stringValue(row["quantity"] ?? row["qty"]).map { "×\($0)" },
                price: RichCardAliasHelper.stringValue(row["price"] ?? row["amount"])
            )
        }
        return ReceiptCommerceCardData(
            cardType: type,
            title: env["title"]?.text ?? data["title"]?.text ?? data["eventName"]?.text ?? data["carrier"]?.text ?? type.capitalized,
            merchant: data["merchant"]?.text ?? data["vendor"]?.text ?? data["restaurant"]?.text ?? data["carrier"]?.text ?? "",
            orderNumber: data["orderNumber"]?.text ?? data["orderId"]?.text ?? data["confirmationCode"]?.text,
            status: data["status"]?.text ?? data["deliveryStatus"]?.text,
            total: RichCardAliasHelper.stringValue(data["total"] ?? data["amount"] ?? data["price"]),
            dateLabel: data["date"]?.text ?? data["estimatedDelivery"]?.text ?? data["eventDate"]?.text ?? data["time"]?.text,
            trackingNumber: data["trackingNumber"]?.text ?? data["tracking"]?.text,
            venue: data["venue"]?.text ?? data["location"]?.text ?? data["address"]?.text,
            items: items
        )
    }
}

public struct TravelCardItem: Sendable, Equatable, Identifiable {
    public var id: String { name + ":" + (subtitle ?? "") }
    public var name: String
    public var subtitle: String?
    public var detail: String?
    public var rating: String?
    public var price: String?
    public var badge: String?
    public var url: String?

    public init(name: String, subtitle: String? = nil, detail: String? = nil, rating: String? = nil, price: String? = nil, badge: String? = nil, url: String? = nil) {
        self.name = name
        self.subtitle = subtitle
        self.detail = detail
        self.rating = rating
        self.price = price
        self.badge = badge
        self.url = url
    }
}

public struct TravelPlaceCardData: Sendable, Equatable {
    public var cardType: String
    public var title: String
    public var subtitle: String?
    public var items: [TravelCardItem]

    public init(cardType: String, title: String, subtitle: String? = nil, items: [TravelCardItem] = []) {
        self.cardType = cardType
        self.title = title
        self.subtitle = subtitle
        self.items = items
    }

    public static func extract(from text: String, raw: JSONValue) -> TravelPlaceCardData? {
        guard let (type, data, env) = RichCardAliasHelper.unwrapCardPayload(from: text, raw: raw),
              ["places", "flights", "hotels", "rental-cars"].contains(type) else { return nil }
        let rawList = RichCardAliasHelper.firstArray(
            in: data,
            keys: ["items", "places", "flights", "hotels", "cars", "results"]
        )
        var items: [TravelCardItem] = rawList.compactMap { row in
            guard let name = RichCardAliasHelper.firstText(
                in: row,
                keys: ["name", "airline", "route", "model", "title"]
            ) else { return nil }
            let sub = RichCardAliasHelper.firstText(
                in: row,
                keys: ["address", "neighborhood", "flightNumber", "company", "category"]
            )
            let detail = RichCardAliasHelper.firstText(
                in: row,
                keys: ["hours", "duration", "dates"]
            )
            return TravelCardItem(
                name: name,
                subtitle: sub,
                detail: detail,
                rating: RichCardAliasHelper.stringValue(row["rating"]),
                price: RichCardAliasHelper.stringValue(row["price"] ?? row["rate"] ?? row["priceLevel"]),
                badge: row["stops"]?.text ?? row["status"]?.text,
                url: row["url"]?.text
            )
        }
        if items.isEmpty, let singleName = data["name"]?.text ?? data["route"]?.text {
            items = [TravelCardItem(
                name: singleName,
                subtitle: data["address"]?.text ?? data["airline"]?.text,
                detail: data["duration"]?.text ?? data["dates"]?.text,
                rating: RichCardAliasHelper.stringValue(data["rating"]),
                price: RichCardAliasHelper.stringValue(data["price"]),
                url: data["url"]?.text
            )]
        }
        guard !items.isEmpty else { return nil }
        return TravelPlaceCardData(
            cardType: type,
            title: env["title"]?.text ?? data["title"]?.text ?? type.capitalized,
            subtitle: env["subtitle"]?.text ?? data["location"]?.text ?? data["query"]?.text,
            items: items
        )
    }
}

public struct XPostCardData: Sendable, Equatable {
    public var cardType: String
    public var authorName: String
    public var handle: String
    public var content: String
    public var timestamp: String?
    public var likes: String?
    public var reposts: String?
    public var replies: String?
    public var url: String?
    public var verified: Bool
    public var quotedAuthor: String?
    public var quotedHandle: String?
    public var quotedContent: String?
    public var mediaUrls: [String]

    public init(
        cardType: String = "x-post",
        authorName: String,
        handle: String = "",
        content: String = "",
        timestamp: String? = nil,
        likes: String? = nil,
        reposts: String? = nil,
        replies: String? = nil,
        url: String? = nil,
        verified: Bool = false,
        quotedAuthor: String? = nil,
        quotedHandle: String? = nil,
        quotedContent: String? = nil,
        mediaUrls: [String] = []
    ) {
        self.cardType = cardType
        self.authorName = authorName
        self.handle = handle
        self.content = content
        self.timestamp = timestamp
        self.likes = likes
        self.reposts = reposts
        self.replies = replies
        self.url = url
        self.verified = verified
        self.quotedAuthor = quotedAuthor
        self.quotedHandle = quotedHandle
        self.quotedContent = quotedContent
        self.mediaUrls = mediaUrls
    }

    public static func extract(from text: String, raw: JSONValue) -> XPostCardData? {
        guard let (type, data, env) = RichCardAliasHelper.unwrapCardPayload(from: text, raw: raw),
              ["x-post", "x-account", "x-chat-thread", "x"].contains(type) else { return nil }
        let author = data["author"]?.text ?? data["authorName"]?.text ?? data["name"]?.text ?? env["title"]?.text ?? "X"
        let handleRaw = data["handle"]?.text ?? data["username"]?.text ?? ""
        let handle = handleRaw.isEmpty ? "" : (handleRaw.hasPrefix("@") ? handleRaw : "@\(handleRaw)")
        let content = data["text"]?.text ?? data["content"]?.text ?? data["bio"]?.text ?? data["summary"]?.text ?? ""
        guard !author.isEmpty || !content.isEmpty else { return nil }
        let quoted = data["quotedPost"] ?? data["quote"]
        let qAuthor = quoted?["authorName"]?.text ?? quoted?["author"]?.text
        let qHandleRaw = quoted?["handle"]?.text ?? quoted?["authorHandle"]?.text
        let qHandle = qHandleRaw.map { $0.hasPrefix("@") ? $0 : "@\($0)" }
        let qContent = quoted?["text"]?.text ?? quoted?["body"]?.text ?? quoted?["content"]?.text
        let media = ((data["media"]?.array ?? []).compactMap { $0["url"]?.text ?? $0.text }
            + (data["images"]?.array ?? []).compactMap(\.text))
            .filter { !$0.isEmpty }
        return XPostCardData(
            cardType: type,
            authorName: author,
            handle: handle,
            content: content,
            timestamp: data["timestamp"]?.text ?? data["createdAt"]?.text,
            likes: RichCardAliasHelper.stringValue(data["likes"] ?? data["likeCount"]),
            reposts: RichCardAliasHelper.stringValue(data["reposts"] ?? data["repostCount"]),
            replies: RichCardAliasHelper.stringValue(data["replies"] ?? data["replyCount"]),
            url: data["url"]?.text,
            verified: data["verified"]?.bool ?? false,
            quotedAuthor: qAuthor,
            quotedHandle: qHandle,
            quotedContent: qContent,
            mediaUrls: Array(media.prefix(4))
        )
    }
}

public struct McpAppCardData: Sendable, Equatable {
    public var appName: String
    public var serverName: String?
    public var title: String
    public var summary: String
    public var status: String?
    public var url: String?
    public var fields: [(key: String, value: String)]

    public init(
        appName: String,
        serverName: String? = nil,
        title: String = "",
        summary: String = "",
        status: String? = nil,
        url: String? = nil,
        fields: [(key: String, value: String)] = []
    ) {
        self.appName = appName
        self.serverName = serverName
        self.title = title
        self.summary = summary
        self.status = status
        self.url = url
        self.fields = fields
    }

    public static func == (lhs: McpAppCardData, rhs: McpAppCardData) -> Bool {
        lhs.appName == rhs.appName
            && lhs.serverName == rhs.serverName
            && lhs.title == rhs.title
            && lhs.summary == rhs.summary
            && lhs.status == rhs.status
            && lhs.url == rhs.url
            && lhs.fields.count == rhs.fields.count
            && zip(lhs.fields, rhs.fields).allSatisfy { $0.key == $1.key && $0.value == $1.value }
    }

    public static func extract(from text: String, raw: JSONValue) -> McpAppCardData? {
        guard let (type, data, env) = RichCardAliasHelper.unwrapCardPayload(from: text, raw: raw),
              type == "mcp-app" else { return nil }
        let appName = data["appName"]?.text ?? data["toolName"]?.text ?? data["server"]?.text ?? "MCP App"
        let title = env["title"]?.text ?? data["title"]?.text ?? appName
        let summary = data["summary"]?.text ?? data["description"]?.text ?? env["subtitle"]?.text ?? ""
        var fields: [(key: String, value: String)] = []
        if let meta = data["fields"]?.object ?? data["metadata"]?.object {
            for (k, v) in meta.sorted(by: { $0.key < $1.key }) {
                if let s = RichCardAliasHelper.stringValue(v) {
                    fields.append((k, s))
                }
            }
        }
        return McpAppCardData(
            appName: appName,
            serverName: data["serverName"]?.text ?? data["server"]?.text,
            title: title,
            summary: summary,
            status: data["status"]?.text,
            url: data["url"]?.text ?? data["appUrl"]?.text,
            fields: fields
        )
    }
}

// MARK: - Bot Persona Templates (Round 3 Track D2)

public struct BotPersonaTemplate: Sendable, Hashable, Identifiable, Codable {
    public var id: String
    public var name: String
    public var title: String
    public var instructions: String
    public var isBuiltIn: Bool

    public init(id: String, name: String, title: String = "", instructions: String = "", isBuiltIn: Bool = false) {
        self.id = id
        self.name = name
        self.title = title
        self.instructions = instructions
        self.isBuiltIn = isBuiltIn
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        let name = json["name"]?.text ?? json["title"]?.text ?? id
        let title = json["title"]?.text ?? ""
        let instructions = json["instructions"]?.text ?? json["description"]?.text ?? json["systemPrompt"]?.text ?? ""
        self.init(id: id, name: name, title: title, instructions: instructions, isBuiltIn: false)
    }

    public static var builtInPresets: [BotPersonaTemplate] {
        [
            BotPersonaTemplate(
                id: "general",
                name: L10n.t("全能助手", "General"),
                title: L10n.t("通用智能助理", "General-purpose assistant"),
                instructions: L10n.t(
                    "你是一位全能、可靠、善于沟通的智能助手。先理解目标，再给出清晰、可执行的回答；遇到不确定的信息时坦诚说明。",
                    "You are a reliable, well-rounded assistant. Understand the goal first, then answer clearly and actionably, and say so when you are unsure."
                ),
                isBuiltIn: true
            ),
            BotPersonaTemplate(
                id: "code-review",
                name: L10n.t("代码审查", "Code Reviewer"),
                title: L10n.t("代码审查与架构建议", "Code review & architecture"),
                instructions: L10n.t(
                    "你是一位资深工程师，负责审查代码：指出缺陷、安全隐患与性能问题，给出最小改动的修复建议，并说明取舍理由。",
                    "You are a senior engineer reviewing code: point out bugs, security and performance issues, propose minimal fixes, and explain the trade-offs."
                ),
                isBuiltIn: true
            ),
            BotPersonaTemplate(
                id: "writing",
                name: L10n.t("写作润色", "Writing Polisher"),
                title: L10n.t("文案写作与润色", "Copywriting & editing"),
                instructions: L10n.t(
                    "你是一位细腻的写作编辑：保持作者原意，优化结构、措辞与语气，让文字更清晰、有节奏、有感染力。",
                    "You are a careful editor: keep the author's intent while improving structure, wording and tone so the text reads clearly and with rhythm."
                ),
                isBuiltIn: true
            ),
            BotPersonaTemplate(
                id: "research",
                name: L10n.t("研究分析", "Research Analyst"),
                title: L10n.t("调研与深度分析", "Research & deep analysis"),
                instructions: L10n.t(
                    "你是一位严谨的研究分析师：拆解问题、搜集并交叉验证信息、给出结构化结论，并标明依据与不确定性。",
                    "You are a rigorous analyst: break problems down, gather and cross-check information, and deliver structured conclusions with sources and caveats."
                ),
                isBuiltIn: true
            ),
        ]
    }
}

// MARK: - CJK-Safe Karaoke Transcript Segmenter (Round 3 Track D3)

public struct KaraokeTranscriptSegment: Sendable, Hashable, Identifiable {
    public var id: Int
    public var text: String
    public var startRatio: Double
    public var endRatio: Double

    public init(id: Int, text: String, startRatio: Double, endRatio: Double) {
        self.id = id
        self.text = text
        self.startRatio = startRatio
        self.endRatio = endRatio
    }
}

public struct KaraokeTranscriptLayout: Sendable, Hashable {
    public let joinedText: String
    public let segmentEndUTF8Offsets: [Int]

    public init(joinedText: String, segmentEndUTF8Offsets: [Int]) {
        self.joinedText = joinedText
        self.segmentEndUTF8Offsets = segmentEndUTF8Offsets
    }
}

public enum KaraokeTranscriptSegmenter {
    private final class CachedSegmentsBox: NSObject {
        let segments: [KaraokeTranscriptSegment]
        init(_ segments: [KaraokeTranscriptSegment]) {
            self.segments = segments
        }
    }

    private final class SegmentCacheStorage: @unchecked Sendable {
        let cache: NSCache<NSString, CachedSegmentsBox> = {
            let c = NSCache<NSString, CachedSegmentsBox>()
            c.countLimit = 128
            c.totalCostLimit = 512 * 1024
            return c
        }()
        private let lock = NSLock()
        private var hits = 0
        private var misses = 0

        func get(_ key: String) -> [KaraokeTranscriptSegment]? {
            let hit = cache.object(forKey: key as NSString)?.segments
            lock.lock()
            if hit != nil { hits += 1 } else { misses += 1 }
            lock.unlock()
            return hit
        }

        func set(_ key: String, segments: [KaraokeTranscriptSegment]) {
            cache.setObject(CachedSegmentsBox(segments), forKey: key as NSString, cost: key.utf8.count)
        }

        func stats() -> (hits: Int, misses: Int) {
            lock.lock()
            defer { lock.unlock() }
            return (hits, misses)
        }

        func reset() {
            cache.removeAllObjects()
            lock.lock()
            hits = 0
            misses = 0
            lock.unlock()
        }
    }

    private static let segmentCache = SegmentCacheStorage()
    @TaskLocal private static var scopedSegmentCacheForTesting: SegmentCacheStorage?

    private static var activeSegmentCache: SegmentCacheStorage {
        scopedSegmentCacheForTesting ?? segmentCache
    }

    static func withIsolatedSegmentCacheForTesting<T>(_ body: () throws -> T) rethrows -> T {
        try $scopedSegmentCacheForTesting.withValue(SegmentCacheStorage(), operation: body)
    }

    static func segmentCacheStatsForTesting() -> (hits: Int, misses: Int) {
        activeSegmentCache.stats()
    }

    static func resetSegmentCacheForTesting() {
        activeSegmentCache.reset()
    }

    /// Splits mixed English/CJK transcript text into word/character tokens with proportional `[0, 1]` time ranges.
    public static func segment(_ raw: String) -> [KaraokeTranscriptSegment] {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return [] }
        let cacheStorage = activeSegmentCache
        if let cached = cacheStorage.get(raw) {
            return cached
        }

        var tokens: [String] = []
        var latinBuffer = ""

        func flushLatin() {
            if !latinBuffer.isEmpty {
                tokens.append(latinBuffer)
                latinBuffer.removeAll(keepingCapacity: true)
            }
        }

        for scalar in trimmed.unicodeScalars {
            let v = scalar.value
            let isCJK = (v >= 0x4E00 && v <= 0x9FFF)
                || (v >= 0x3400 && v <= 0x4DBF)
                || (v >= 0x3040 && v <= 0x30FF)
                || (v >= 0xAC00 && v <= 0xD7AF)
            if CharacterSet.whitespacesAndNewlines.contains(scalar) {
                flushLatin()
            } else if isCJK {
                flushLatin()
                tokens.append(String(scalar))
            } else {
                latinBuffer.unicodeScalars.append(scalar)
            }
        }
        flushLatin()

        guard !tokens.isEmpty else { return [] }
        let weights = tokens.map { max(1.0, Double($0.count)) }
        let totalWeight = max(1.0, weights.reduce(0, +))
        var cursor = 0.0
        var segments: [KaraokeTranscriptSegment] = []
        segments.reserveCapacity(tokens.count)
        for (idx, tok) in tokens.enumerated() {
            let next = idx == tokens.count - 1 ? 1.0 : min(1.0, cursor + weights[idx] / totalWeight)
            segments.append(KaraokeTranscriptSegment(id: idx, text: tok, startRatio: cursor, endRatio: next))
            cursor = next
        }
        cacheStorage.set(raw, segments: segments)
        return segments
    }

    public static func activeSegmentIndex(in segments: [KaraokeTranscriptSegment], progress: Double) -> Int? {
        guard !segments.isEmpty, progress > 0 else { return nil }
        let clamped = min(1.0, max(0.0, progress))
        if let hit = segments.firstIndex(where: { clamped >= $0.startRatio && clamped < $0.endRatio }) {
            return hit
        }
        return clamped >= 0.99 ? segments.count - 1 : 0
    }

    public static func spokenSegmentCount(in segments: [KaraokeTranscriptSegment], progress: Double) -> Int {
        guard !segments.isEmpty, progress > 0 else { return 0 }
        guard let active = activeSegmentIndex(in: segments, progress: progress) else { return 0 }
        return active + 1
    }

    public static func buildJoinedLayout(for segments: [KaraokeTranscriptSegment]) -> KaraokeTranscriptLayout {
        guard !segments.isEmpty else {
            return KaraokeTranscriptLayout(joinedText: "", segmentEndUTF8Offsets: [])
        }
        var joined = ""
        var totalEstimate = max(0, segments.count - 1)
        for seg in segments {
            totalEstimate += seg.text.utf8.count
        }
        joined.reserveCapacity(totalEstimate)
        var offsets: [Int] = []
        offsets.reserveCapacity(segments.count)
        var utf8Cursor = 0
        for (idx, seg) in segments.enumerated() {
            if idx > 0 {
                joined.append(" ")
                utf8Cursor += 1
            }
            joined.append(seg.text)
            utf8Cursor += seg.text.utf8.count
            offsets.append(utf8Cursor)
        }
        return KaraokeTranscriptLayout(joinedText: joined, segmentEndUTF8Offsets: offsets)
    }

    /// Builds a layout over `text` itself so original newlines and CJK spacing remain identical between idle and playing states.
    public static func buildPreservedLayout(for text: String, segments: [KaraokeTranscriptSegment]) -> KaraokeTranscriptLayout {
        guard !segments.isEmpty else {
            return KaraokeTranscriptLayout(joinedText: text, segmentEndUTF8Offsets: [])
        }
        var offsets: [Int] = []
        offsets.reserveCapacity(segments.count)
        let utf8 = text.utf8
        var searchStart = text.startIndex
        for seg in segments {
            if let range = text.range(of: seg.text, options: .literal, range: searchStart..<text.endIndex) {
                let endOffset = utf8.distance(from: utf8.startIndex, to: range.upperBound)
                offsets.append(endOffset)
                searchStart = range.upperBound
            } else {
                offsets.append(offsets.last ?? 0)
            }
        }
        return KaraokeTranscriptLayout(joinedText: text, segmentEndUTF8Offsets: offsets)
    }

    public static func spokenPrefixEndIndex(
        in attributed: AttributedString,
        layout: KaraokeTranscriptLayout,
        spokenCount: Int
    ) -> AttributedString.Index? {
        guard spokenCount > 0, !layout.segmentEndUTF8Offsets.isEmpty else { return nil }
        let clamped = min(spokenCount, layout.segmentEndUTF8Offsets.count)
        let targetUTF8Offset = layout.segmentEndUTF8Offsets[clamped - 1]
        let utf8 = layout.joinedText.utf8
        guard targetUTF8Offset >= 0, targetUTF8Offset <= utf8.count else { return nil }
        let charIdx = utf8.index(utf8.startIndex, offsetBy: targetUTF8Offset)
        return AttributedString.Index(charIdx, within: attributed)
    }
}

// MARK: - Connectors, OAuth & Desktop CUA Models

public enum ConnectorCategory: String, CaseIterable, Identifiable, Sendable, Codable {
    case office
    case comm
    case dev
    case data
    case sales
    case finance
    case design
    case local
    case custom

    public var id: String { rawValue }

    /// Seven primary filter categories shown as chips in ConnectorsView.
    public static let filterTabs: [ConnectorCategory] = [
        .office, .comm, .dev, .data, .sales, .finance, .design
    ]

    public var title: String {
        switch self {
        case .office: return L10n.t("办公效率", "Office")
        case .comm: return L10n.t("沟通协作", "Comm")
        case .dev: return L10n.t("研发工具", "Dev")
        case .data: return L10n.t("数据与库", "Data")
        case .sales: return L10n.t("销售 CRM", "Sales")
        case .finance: return L10n.t("财务支付", "Finance")
        case .design: return L10n.t("设计与创意", "Design")
        case .local: return L10n.t("本地 MCP", "Local MCP")
        case .custom: return L10n.t("自定义", "Custom")
        }
    }

    public var systemImage: String {
        switch self {
        case .office: return "doc.text"
        case .comm: return "bubble.left.and.bubble.right"
        case .dev: return "chevron.left.forwardslash.chevron.right"
        case .data: return "cylinder.split.1x2"
        case .sales: return "briefcase"
        case .finance: return "creditcard"
        case .design: return "paintbrush"
        case .local: return "terminal"
        case .custom: return "puzzlepiece.extension"
        }
    }

    public static func from(_ raw: String?) -> ConnectorCategory {
        guard let raw else { return .custom }
        return ConnectorCategory(rawValue: raw.lowercased()) ?? .custom
    }
}

public struct ConnectorCatalogItem: Sendable, Hashable, Identifiable, Codable {
    public var id: String
    public var slug: String?
    public var name: String
    public var description: String
    public var category: ConnectorCategory
    public var transport: String
    public var authType: String
    public var iconName: String?
    public var endpointUrl: String?
    public var command: String?
    public var args: [String]
    public var scopes: [String]
    public var featured: Bool
    public var official: Bool
    public var tags: [String]

    public init(
        id: String,
        slug: String? = nil,
        name: String,
        description: String = "",
        category: ConnectorCategory,
        transport: String = "http",
        authType: String = "none",
        iconName: String? = nil,
        endpointUrl: String? = nil,
        command: String? = nil,
        args: [String] = [],
        scopes: [String] = [],
        featured: Bool = false,
        official: Bool = false,
        tags: [String] = []
    ) {
        self.id = id
        self.slug = slug
        self.name = name
        self.description = description
        self.category = category
        self.transport = transport
        self.authType = authType
        self.iconName = iconName
        self.endpointUrl = endpointUrl
        self.command = command
        self.args = args
        self.scopes = scopes
        self.featured = featured
        self.official = official
        self.tags = tags
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.string, !id.isEmpty else { return nil }
        self.init(
            id: id,
            slug: json["slug"]?.text,
            name: json["name"]?.text ?? id,
            description: json["description"]?.text ?? "",
            category: ConnectorCategory.from(json["category"]?.string),
            transport: json["transport"]?.text ?? "http",
            authType: json["authType"]?.text ?? "none",
            iconName: json["iconName"]?.text,
            endpointUrl: json["endpointUrl"]?.text,
            command: json["command"]?.text,
            args: json["args"]?.array?.compactMap(\.string) ?? [],
            scopes: json["scopes"]?.array?.compactMap(\.string) ?? [],
            featured: json["featured"]?.bool ?? false,
            official: json["official"]?.bool ?? false,
            tags: json["tags"]?.array?.compactMap(\.string) ?? []
        )
    }
}

public struct ConnectorAccount: Sendable, Hashable, Identifiable, Codable {
    public var id: String
    public var connectorId: String
    public var label: String?
    public var email: String?
    public var subject: String?
    public var status: String
    public var scopes: [String]
    public var isDefault: Bool

    public init(
        id: String,
        connectorId: String,
        label: String? = nil,
        email: String? = nil,
        subject: String? = nil,
        status: String = "active",
        scopes: [String] = [],
        isDefault: Bool = false
    ) {
        self.id = id
        self.connectorId = connectorId
        self.label = label
        self.email = email
        self.subject = subject
        self.status = status
        self.scopes = scopes
        self.isDefault = isDefault
    }

    public init?(json: JSONValue, fallbackConnectorId: String = "") {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        self.init(
            id: id,
            connectorId: json["connectorId"]?.text ?? fallbackConnectorId,
            label: json["label"]?.text,
            email: json["email"]?.text,
            subject: json["subject"]?.text,
            status: json["status"]?.text ?? "active",
            scopes: json["scopes"]?.array?.compactMap(\.string) ?? [],
            isDefault: json["isDefault"]?.bool ?? false
        )
    }

    public var displayLabel: String {
        if let label, !label.isEmpty { return label }
        if let email, !email.isEmpty { return email }
        if let subject, !subject.isEmpty { return subject }
        return id
    }
}

public struct ConnectorToolDef: Sendable, Hashable, Identifiable, Codable {
    public var id: String { name }
    public var name: String
    public var connectorId: String?
    public var title: String?
    public var description: String
    public var readOnlyHint: Bool?
    public var destructiveHint: Bool?
    public var enabled: Bool

    public init(
        name: String,
        connectorId: String? = nil,
        title: String? = nil,
        description: String = "",
        readOnlyHint: Bool? = nil,
        destructiveHint: Bool? = nil,
        enabled: Bool = true
    ) {
        self.name = name
        self.connectorId = connectorId
        self.title = title
        self.description = description
        self.readOnlyHint = readOnlyHint
        self.destructiveHint = destructiveHint
        self.enabled = enabled
    }

    public init?(json: JSONValue, connectorId: String? = nil) {
        if let str = json.string, !str.isEmpty {
            self.init(name: str, connectorId: connectorId)
            return
        }
        guard let name = json["name"]?.text, !name.isEmpty else { return nil }
        self.init(
            name: name,
            connectorId: json["connectorId"]?.text ?? connectorId,
            title: json["title"]?.text,
            description: json["description"]?.text ?? "",
            readOnlyHint: json["readOnlyHint"]?.bool,
            destructiveHint: json["destructiveHint"]?.bool,
            enabled: json["enabled"]?.bool ?? true
        )
    }
}

public struct InstalledConnector: Sendable, Hashable, Identifiable, Codable {
    public var id: String
    public var catalogId: String?
    public var name: String
    public var kind: String
    public var category: ConnectorCategory
    public var enabled: Bool
    public var url: String?
    public var command: String?
    public var args: [String]
    public var customInstructions: String?
    public var disabledTools: [String]
    public var accounts: [ConnectorAccount]
    public var activeAccountId: String?
    public var status: String
    public var lastCheckedAtMs: Double?
    public var error: String?
    public var tools: [ConnectorToolDef]

    public init(
        id: String,
        catalogId: String? = nil,
        name: String,
        kind: String = "mcp-http",
        category: ConnectorCategory = .custom,
        enabled: Bool = true,
        url: String? = nil,
        command: String? = nil,
        args: [String] = [],
        customInstructions: String? = nil,
        disabledTools: [String] = [],
        accounts: [ConnectorAccount] = [],
        activeAccountId: String? = nil,
        status: String = "unknown",
        lastCheckedAtMs: Double? = nil,
        error: String? = nil,
        tools: [ConnectorToolDef] = []
    ) {
        self.id = id
        self.catalogId = catalogId
        self.name = name
        self.kind = kind
        self.category = category
        self.enabled = enabled
        self.url = url
        self.command = command
        self.args = args
        self.customInstructions = customInstructions
        self.disabledTools = disabledTools
        self.accounts = accounts
        self.activeAccountId = activeAccountId
        self.status = status
        self.lastCheckedAtMs = lastCheckedAtMs
        self.error = error
        self.tools = tools
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        let accountsArr = (json["accounts"]?.array ?? []).compactMap {
            ConnectorAccount(json: $0, fallbackConnectorId: id)
        }
        let toolsArr = (json["tools"]?.array ?? []).compactMap {
            ConnectorToolDef(json: $0, connectorId: id)
        }
        let enabled = json["enabled"]?.bool ?? true
        let fallbackStatus = enabled ? "connected" : "disconnected"
        self.init(
            id: id,
            catalogId: json["catalogId"]?.text ?? json["catalog_id"]?.text,
            name: json["name"]?.text ?? id,
            kind: json["kind"]?.text ?? "mcp-http",
            category: ConnectorCategory.from(json["category"]?.string),
            enabled: enabled,
            url: json["url"]?.text,
            command: json["command"]?.text,
            args: json["args"]?.array?.compactMap(\.string) ?? [],
            customInstructions: json["customInstructions"]?.text,
            disabledTools: json["disabledTools"]?.array?.compactMap(\.string) ?? [],
            accounts: accountsArr,
            activeAccountId: json["activeAccountId"]?.text,
            status: json["status"]?.text ?? fallbackStatus,
            lastCheckedAtMs: json["lastCheckedAtMs"]?.double ?? json["last_checked_at_ms"]?.double,
            error: json["error"]?.text ?? json["last_error"]?.text,
            tools: toolsArr
        )
    }
}

public enum ToolPermissionLevel: String, CaseIterable, Identifiable, Sendable, Codable {
    case allow
    case ask
    case deny

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .allow: return L10n.t("始终允许", "Allow")
        case .ask: return L10n.t("每次询问", "Ask")
        case .deny: return L10n.t("拒绝", "Deny")
        }
    }

    public static func from(_ raw: String?) -> ToolPermissionLevel {
        guard let raw else { return .ask }
        return ToolPermissionLevel(rawValue: raw.lowercased()) ?? .ask
    }
}

public struct BotToolPermissions: Sendable, Hashable, Codable {
    public var agentId: String
    public var defaultLevel: ToolPermissionLevel
    public var tools: [String: ToolPermissionLevel]
    public var connectors: [String: ToolPermissionLevel]
    public var updatedAtMs: Double?

    public init(
        agentId: String,
        defaultLevel: ToolPermissionLevel = .ask,
        tools: [String: ToolPermissionLevel] = [:],
        connectors: [String: ToolPermissionLevel] = [:],
        updatedAtMs: Double? = nil
    ) {
        self.agentId = agentId
        self.defaultLevel = defaultLevel
        self.tools = tools
        self.connectors = connectors
        self.updatedAtMs = updatedAtMs
    }

    public init(json: JSONValue, fallbackAgentId: String) {
        var toolMap: [String: ToolPermissionLevel] = [:]
        if let obj = json["tools"]?.object {
            for (k, v) in obj {
                toolMap[k] = ToolPermissionLevel.from(v.string)
            }
        }
        var connMap: [String: ToolPermissionLevel] = [:]
        if let obj = json["connectors"]?.object {
            for (k, v) in obj {
                connMap[k] = ToolPermissionLevel.from(v.string)
            }
        }
        self.init(
            agentId: json["agentId"]?.text ?? fallbackAgentId,
            defaultLevel: ToolPermissionLevel.from(json["defaultLevel"]?.string),
            tools: toolMap,
            connectors: connMap,
            updatedAtMs: json["updatedAtMs"]?.double
        )
    }

    public func toJSON() -> JSONValue {
        .object([
            "agentId": .string(agentId),
            "defaultLevel": .string(defaultLevel.rawValue),
            "tools": .object(tools.mapValues { .string($0.rawValue) }),
            "connectors": .object(connectors.mapValues { .string($0.rawValue) }),
        ])
    }
}

public struct ConnectorHealthResult: Sendable, Hashable, Codable {
    public var connectorId: String
    public var ok: Bool
    public var status: String
    public var latencyMs: Double?
    public var toolCount: Int?
    public var oauthValid: Bool?
    public var checkedAtMs: Double
    public var message: String?
    public var error: String?

    public init(
        connectorId: String,
        ok: Bool,
        status: String,
        latencyMs: Double? = nil,
        toolCount: Int? = nil,
        oauthValid: Bool? = nil,
        checkedAtMs: Double = Date().timeIntervalSince1970 * 1000,
        message: String? = nil,
        error: String? = nil
    ) {
        self.connectorId = connectorId
        self.ok = ok
        self.status = status
        self.latencyMs = latencyMs
        self.toolCount = toolCount
        self.oauthValid = oauthValid
        self.checkedAtMs = checkedAtMs
        self.message = message
        self.error = error
    }

    public init(json: JSONValue, fallbackId: String = "") {
        let okVal = json["ok"]?.bool ?? false
        self.init(
            connectorId: json["connectorId"]?.text ?? fallbackId,
            ok: okVal,
            status: json["status"]?.text ?? (okVal ? "healthy" : "error"),
            latencyMs: json["latencyMs"]?.double,
            toolCount: json["toolCount"]?.int,
            oauthValid: json["oauthValid"]?.bool,
            checkedAtMs: json["checkedAtMs"]?.double ?? Date().timeIntervalSince1970 * 1000,
            message: json["message"]?.text,
            error: json["error"]?.text
        )
    }
}

public struct CuaPermissionStatus: Sendable, Hashable, Codable {
    public var accessibility: String
    public var screenRecording: String
    public var automation: String?
    public var platform: String?
    public var canPrompt: Bool

    public init(
        accessibility: String = "not-determined",
        screenRecording: String = "not-determined",
        automation: String? = nil,
        platform: String? = nil,
        canPrompt: Bool = true
    ) {
        self.accessibility = accessibility
        self.screenRecording = screenRecording
        self.automation = automation
        self.platform = platform
        self.canPrompt = canPrompt
    }

    public init(json: JSONValue) {
        self.init(
            accessibility: json["accessibility"]?.text ?? "not-determined",
            screenRecording: json["screenRecording"]?.text ?? "not-determined",
            automation: json["automation"]?.text,
            platform: json["platform"]?.text,
            canPrompt: json["canPrompt"]?.bool ?? true
        )
    }
}

public struct CuaDriverStatus: Sendable, Hashable, Codable {
    public var available: Bool
    public var running: Bool
    public var version: String?
    public var platform: String
    public var machineId: String?
    public var capabilities: [String]
    public var error: String?

    public init(
        available: Bool = true,
        running: Bool = true,
        version: String? = nil,
        platform: String = "darwin",
        machineId: String? = nil,
        capabilities: [String] = ["cua", "screen", "input", "accessibility"],
        error: String? = nil
    ) {
        self.available = available
        self.running = running
        self.version = version
        self.platform = platform
        self.machineId = machineId
        self.capabilities = capabilities
        self.error = error
    }

    public init(json: JSONValue) {
        self.init(
            available: json["available"]?.bool ?? false,
            running: json["running"]?.bool ?? (json["enabled"]?.bool ?? false),
            version: json["version"]?.text,
            platform: json["platform"]?.text ?? "darwin",
            machineId: json["machineId"]?.text,
            capabilities: json["capabilities"]?.array?.compactMap(\.string) ?? [],
            error: json["error"]?.text
        )
    }
}

public struct RegisteredDesktopComputer: Sendable, Hashable, Identifiable, Codable {
    public var id: String
    public var label: String
    public var hostname: String?
    public var platform: String
    public var connected: Bool
    public var cuaReady: Bool
    public var capabilities: [String]
    public var permissions: CuaPermissionStatus?
    public var localToolPermission: String?

    public init(
        id: String,
        label: String,
        hostname: String? = nil,
        platform: String = "darwin",
        connected: Bool = false,
        cuaReady: Bool = false,
        capabilities: [String] = [],
        permissions: CuaPermissionStatus? = nil,
        localToolPermission: String? = nil
    ) {
        self.id = id
        self.label = label
        self.hostname = hostname
        self.platform = platform
        self.connected = connected
        self.cuaReady = cuaReady
        self.capabilities = capabilities
        self.permissions = permissions
        self.localToolPermission = localToolPermission
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        let perms = json["permissions"].map { CuaPermissionStatus(json: $0) }
        let caps = json["capabilities"]?.array?.compactMap(\.string) ?? []
        let ready = json["cuaReady"]?.bool ?? json["cuaEnabled"]?.bool ?? caps.contains("cua")
        self.init(
            id: id,
            label: json["label"]?.text ?? json["hostname"]?.text ?? id,
            hostname: json["hostname"]?.text,
            platform: json["platform"]?.text ?? "darwin",
            connected: json["connected"]?.bool ?? false,
            cuaReady: ready,
            capabilities: caps,
            permissions: perms,
            localToolPermission: json["localToolPermission"]?.text
        )
    }
}

// MARK: - Avatar Generation DTOs (Round 7)

public struct AvatarGenerateSuccess: Sendable, Hashable, Codable {
    public var imageData: String?
    public var mimeType: String?

    public init(imageData: String? = nil, mimeType: String? = nil) {
        self.imageData = imageData
        self.mimeType = mimeType
    }

    public init?(json: JSONValue) {
        guard json.object != nil else { return nil }
        self.init(imageData: json["imageData"]?.text, mimeType: json["mimeType"]?.text)
    }
}

public struct AvatarGenerateError: Sendable, Hashable, Codable {
    public var error: String?
    public var modelRestricted: Bool
    public var contentSafetyBlocked: Bool
    public var providerStatusCode: Int?
    public var code: String?

    public init(
        error: String? = nil,
        modelRestricted: Bool = false,
        contentSafetyBlocked: Bool = false,
        providerStatusCode: Int? = nil,
        code: String? = nil
    ) {
        self.error = error
        self.modelRestricted = modelRestricted
        self.contentSafetyBlocked = contentSafetyBlocked
        self.providerStatusCode = providerStatusCode
        self.code = code
    }
}

public struct AvatarGenerateResponse: Sendable, Hashable, Codable {
    public var imageBase64: String?
    public var dataUrl: String?
    public var success: AvatarGenerateSuccess?
    public var error: JSONValue?

    public init(
        imageBase64: String? = nil,
        dataUrl: String? = nil,
        success: AvatarGenerateSuccess? = nil,
        error: JSONValue? = nil
    ) {
        self.imageBase64 = imageBase64
        self.dataUrl = dataUrl
        self.success = success
        self.error = error
    }

    public var parsedError: AvatarGenerateError? {
        guard let err = error, !err.isNull else { return nil }
        if let str = err.text, !str.isEmpty {
            return AvatarGenerateError(error: str)
        }
        if err.object != nil {
            return AvatarGenerateError(
                error: err["error"]?.text ?? err["message"]?.text,
                modelRestricted: err["modelRestricted"]?.bool ?? false,
                contentSafetyBlocked: err["contentSafetyBlocked"]?.bool ?? false,
                providerStatusCode: err["providerStatusCode"]?.int,
                code: err["code"]?.text
            )
        }
        return nil
    }

    public var resolvedImageBase64: String? {
        if let img = success?.imageData, !img.isEmpty { return img }
        if let b64 = imageBase64, !b64.isEmpty { return b64 }
        if let du = dataUrl, let range = du.range(of: "base64,") {
            let tail = String(du[range.upperBound...])
            if !tail.isEmpty { return tail }
        }
        return nil
    }

    public var resolvedMimeType: String {
        if let mime = success?.mimeType, !mime.isEmpty { return mime }
        if let du = dataUrl, du.hasPrefix("data:"),
           let semi = du.firstIndex(of: ";") {
            let start = du.index(du.startIndex, offsetBy: 5)
            if start < semi {
                let mime = String(du[start..<semi])
                if !mime.isEmpty { return mime }
            }
        }
        return "image/png"
    }

    public var errorMessage: String? { parsedError?.error }
    public var isModelRestricted: Bool { parsedError?.modelRestricted ?? false }
    public var isContentSafetyBlocked: Bool { parsedError?.contentSafetyBlocked ?? false }

    public func normalized() -> AvatarGenerateResponse {
        let b64 = resolvedImageBase64
        if (imageBase64 == nil || imageBase64?.isEmpty == true), let b64, !b64.isEmpty {
            return AvatarGenerateResponse(imageBase64: b64, dataUrl: dataUrl, success: success, error: error)
        }
        return self
    }

    public init(json: JSONValue) {
        self.init(
            imageBase64: json["imageBase64"]?.text,
            dataUrl: json["dataUrl"]?.text,
            success: json["success"].flatMap(AvatarGenerateSuccess.init(json:)),
            error: json["error"]
        )
    }

    enum CodingKeys: String, CodingKey {
        case imageBase64, dataUrl, success, error
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            imageBase64: try c.decodeIfPresent(String.self, forKey: .imageBase64),
            dataUrl: try c.decodeIfPresent(String.self, forKey: .dataUrl),
            success: try c.decodeIfPresent(AvatarGenerateSuccess.self, forKey: .success),
            error: try c.decodeIfPresent(JSONValue.self, forKey: .error)
        )
    }
}

// MARK: - Voice Call Options, Preferences, Replay & Receipts (Round 7)

public struct VoiceSessionResponse: Sendable, Hashable, Codable {
    public var clientSecret: String
    public var websocketUrl: String
    public var model: String
    public var expiresAtUnixSeconds: Double

    public init(clientSecret: String = "", websocketUrl: String = "", model: String = "", expiresAtUnixSeconds: Double = 0) {
        self.clientSecret = clientSecret
        self.websocketUrl = websocketUrl
        self.model = model
        self.expiresAtUnixSeconds = expiresAtUnixSeconds
    }

    public init(json: JSONValue) {
        self.init(
            clientSecret: json["clientSecret"]?.string ?? "",
            websocketUrl: json["websocketUrl"]?.string ?? "",
            model: json["model"]?.string ?? "",
            expiresAtUnixSeconds: json["expiresAtUnixSeconds"]?.double ?? 0
        )
    }
}

public struct SpeedRange: Sendable, Hashable, Codable {
    public var min: Double
    public var max: Double
    public var `default`: Double

    public init(min: Double = 0.5, max: Double = 2.0, default defaultVal: Double = 1.0) {
        self.min = min
        self.max = max
        self.default = defaultVal
    }

    public init(json: JSONValue) {
        self.init(
            min: json["min"]?.double ?? 0.5,
            max: json["max"]?.double ?? 2.0,
            default: json["default"]?.double ?? 1.0
        )
    }

    enum CodingKeys: String, CodingKey {
        case min, max, `default`
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            min: try c.decodeIfPresent(Double.self, forKey: .min) ?? 0.5,
            max: try c.decodeIfPresent(Double.self, forKey: .max) ?? 2.0,
            default: try c.decodeIfPresent(Double.self, forKey: .default) ?? 1.0
        )
    }
}

public struct VoiceOption: Sendable, Hashable, Codable, Identifiable {
    public var id: String
    public var name: String
    public var language: String?
    public var previewText: String?

    public init(id: String, name: String, language: String? = nil, previewText: String? = nil) {
        self.id = id
        self.name = name
        self.language = language
        self.previewText = previewText
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        self.init(
            id: id,
            name: json["name"]?.text ?? id,
            language: json["language"]?.text,
            previewText: json["previewText"]?.text
        )
    }
}

public struct VoiceOptionsResponse: Sendable, Hashable, Codable {
    public var enabled: Bool
    public var automatic: Bool
    public var voices: [VoiceOption]
    public var speed: SpeedRange
    public var speeds: [Double]

    public init(
        enabled: Bool = true,
        automatic: Bool = true,
        voices: [VoiceOption] = [],
        speed: SpeedRange = SpeedRange(),
        speeds: [Double] = [0.75, 1.0, 1.25, 1.5]
    ) {
        self.enabled = enabled
        self.automatic = automatic
        self.voices = voices
        self.speed = speed
        self.speeds = speeds
    }

    public init(json: JSONValue) {
        let speedObj = json["speed"].map(SpeedRange.init(json:)) ?? SpeedRange()
        let parsedSpeeds = json["speeds"]?.array?.compactMap(\.double) ?? [0.75, 1.0, 1.25, 1.5]
        let parsedVoices = (json["voices"]?.array ?? []).compactMap(VoiceOption.init(json:))
        self.init(
            enabled: json["enabled"]?.bool ?? true,
            automatic: json["automatic"]?.bool ?? true,
            voices: parsedVoices,
            speed: speedObj,
            speeds: parsedSpeeds
        )
    }

    enum CodingKeys: String, CodingKey {
        case enabled, automatic, voices, speed, speeds
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            enabled: try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true,
            automatic: try c.decodeIfPresent(Bool.self, forKey: .automatic) ?? true,
            voices: try c.decodeIfPresent([VoiceOption].self, forKey: .voices) ?? [],
            speed: try c.decodeIfPresent(SpeedRange.self, forKey: .speed) ?? SpeedRange(),
            speeds: try c.decodeIfPresent([Double].self, forKey: .speeds) ?? [0.75, 1.0, 1.25, 1.5]
        )
    }
}

public struct VoicePreference: Sendable, Hashable, Codable {
    public var id: String?
    public var voiceId: String?
    public var speed: Double?

    public var resolvedId: String? {
        if let id = id?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty { return id }
        if let voiceId = voiceId?.trimmingCharacters(in: .whitespacesAndNewlines), !voiceId.isEmpty { return voiceId }
        return nil
    }

    public init(id: String? = nil, voiceId: String? = nil, speed: Double? = nil) {
        self.id = id
        self.voiceId = voiceId
        self.speed = speed
    }

    public init(json: JSONValue) {
        self.init(
            id: json["id"]?.text,
            voiceId: json["voiceId"]?.text,
            speed: json["speed"]?.double
        )
    }
}

public struct VoicePreferenceResponse: Sendable, Hashable, Codable {
    public var ok: Bool
    public var applied: Bool
    public var voice: VoicePreference?

    public init(ok: Bool = true, applied: Bool = false, voice: VoicePreference? = nil) {
        self.ok = ok
        self.applied = applied
        self.voice = voice
    }

    public init(json: JSONValue) {
        self.init(
            ok: json["ok"]?.bool ?? true,
            applied: json["applied"]?.bool ?? false,
            voice: json["voice"].flatMap { $0.object != nil ? VoicePreference(json: $0) : nil }
        )
    }

    enum CodingKeys: String, CodingKey {
        case ok, applied, voice
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            ok: try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true,
            applied: try c.decodeIfPresent(Bool.self, forKey: .applied) ?? false,
            voice: try c.decodeIfPresent(VoicePreference.self, forKey: .voice)
        )
    }
}

public struct VoiceReplayResponse: Sendable, Hashable, Codable {
    public var ok: Bool
    public var audioBase64: String?
    public var audio: String?
    public var mimeType: String
    public var cache: String?
    public var source: String?
    public var durationMs: Double?
    public var streamUrl: String?

    public var resolvedAudioBase64: String? {
        if let a = audioBase64?.trimmingCharacters(in: .whitespacesAndNewlines), !a.isEmpty { return a }
        if let a = audio?.trimmingCharacters(in: .whitespacesAndNewlines), !a.isEmpty { return a }
        return nil
    }

    public init(
        ok: Bool = true,
        audioBase64: String? = nil,
        audio: String? = nil,
        mimeType: String = "audio/wav",
        cache: String? = nil,
        source: String? = nil,
        durationMs: Double? = nil,
        streamUrl: String? = nil
    ) {
        self.ok = ok
        self.audioBase64 = audioBase64
        self.audio = audio
        self.mimeType = mimeType
        self.cache = cache
        self.source = source
        self.durationMs = durationMs
        self.streamUrl = streamUrl
    }

    public init(json: JSONValue) {
        self.init(
            ok: json["ok"]?.bool ?? true,
            audioBase64: json["audioBase64"]?.text,
            audio: json["audio"]?.text,
            mimeType: json["mimeType"]?.text ?? "audio/wav",
            cache: json["cache"]?.text,
            source: json["source"]?.text,
            durationMs: json["durationMs"]?.double,
            streamUrl: json["streamUrl"]?.text
        )
    }

    enum CodingKeys: String, CodingKey {
        case ok, audioBase64, audio, mimeType, cache, source, durationMs, streamUrl
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            ok: try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true,
            audioBase64: try c.decodeIfPresent(String.self, forKey: .audioBase64),
            audio: try c.decodeIfPresent(String.self, forKey: .audio),
            mimeType: try c.decodeIfPresent(String.self, forKey: .mimeType) ?? "audio/wav",
            cache: try c.decodeIfPresent(String.self, forKey: .cache),
            source: try c.decodeIfPresent(String.self, forKey: .source),
            durationMs: try c.decodeIfPresent(Double.self, forKey: .durationMs),
            streamUrl: try c.decodeIfPresent(String.self, forKey: .streamUrl)
        )
    }
}

public struct AudioStreamTicketResponse: Sendable, Hashable, Codable {
    public var ok: Bool
    public var streamUrl: String
    public var mimeType: String
    public var source: String?
    public var durationMs: Double?
    public var expiresAtMs: Double?

    public init(
        ok: Bool = true,
        streamUrl: String = "",
        mimeType: String = "audio/mpeg",
        source: String? = nil,
        durationMs: Double? = nil,
        expiresAtMs: Double? = nil
    ) {
        self.ok = ok
        self.streamUrl = streamUrl
        self.mimeType = mimeType
        self.source = source
        self.durationMs = durationMs
        self.expiresAtMs = expiresAtMs
    }

    public init(json: JSONValue) {
        self.init(
            ok: json["ok"]?.bool ?? true,
            streamUrl: json["streamUrl"]?.text ?? "",
            mimeType: json["mimeType"]?.text ?? "audio/mpeg",
            source: json["source"]?.text,
            durationMs: json["durationMs"]?.double,
            expiresAtMs: json["expiresAtMs"]?.double
        )
    }

    enum CodingKeys: String, CodingKey {
        case ok, streamUrl, mimeType, source, durationMs, expiresAtMs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            ok: try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true,
            streamUrl: try c.decodeIfPresent(String.self, forKey: .streamUrl) ?? "",
            mimeType: try c.decodeIfPresent(String.self, forKey: .mimeType) ?? "audio/mpeg",
            source: try c.decodeIfPresent(String.self, forKey: .source),
            durationMs: try c.decodeIfPresent(Double.self, forKey: .durationMs),
            expiresAtMs: try c.decodeIfPresent(Double.self, forKey: .expiresAtMs)
        )
    }
}

public struct VoiceCallTurn: Sendable, Hashable, Codable, Identifiable {
    public var id: String
    public var speaker: String
    public var text: String
    public var atMs: Double
    public var timestampMs: Double
    public var hasCachedAudio: Bool

    public var effectiveTimestampMs: Double {
        atMs > 0 ? atMs : timestampMs
    }

    public init(
        id: String = "",
        speaker: String = "assistant",
        text: String = "",
        atMs: Double = 0,
        timestampMs: Double = 0,
        hasCachedAudio: Bool = false
    ) {
        self.id = id
        self.speaker = speaker
        self.text = text
        self.atMs = atMs > 0 ? atMs : timestampMs
        self.timestampMs = timestampMs > 0 ? timestampMs : atMs
        self.hasCachedAudio = hasCachedAudio
    }

    public init?(json: JSONValue, fallbackId: String = "") {
        guard json.object != nil else { return nil }
        guard let text = json["text"]?.string ?? json["content"]?.string else { return nil }
        let at = json["atMs"]?.double ?? 0
        let ts = json["timestampMs"]?.double ?? at
        self.init(
            id: json["id"]?.text ?? fallbackId,
            speaker: json["speaker"]?.text ?? json["role"]?.text ?? "assistant",
            text: text,
            atMs: at,
            timestampMs: ts,
            hasCachedAudio: json["hasCachedAudio"]?.bool ?? false
        )
    }

    enum CodingKeys: String, CodingKey {
        case id, speaker, text, atMs, timestampMs, hasCachedAudio
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let at = try c.decodeIfPresent(Double.self, forKey: .atMs) ?? 0
        let ts = try c.decodeIfPresent(Double.self, forKey: .timestampMs) ?? at
        self.init(
            id: try c.decodeIfPresent(String.self, forKey: .id) ?? "",
            speaker: try c.decodeIfPresent(String.self, forKey: .speaker) ?? "assistant",
            text: try c.decodeIfPresent(String.self, forKey: .text) ?? "",
            atMs: at,
            timestampMs: ts,
            hasCachedAudio: try c.decodeIfPresent(Bool.self, forKey: .hasCachedAudio) ?? false
        )
    }
}

public struct VoiceCallRecord: Sendable, Hashable, Codable {
    public var callId: String
    public var durationMs: Double
    public var startedAtMs: Double
    public var endedAtMs: Double
    public var ending: String?
    public var description: String?
    public var summary: String?
    public var turns: [VoiceCallTurn]
    public var turnCount: Int?

    public init(
        callId: String = "",
        durationMs: Double = 0,
        startedAtMs: Double = 0,
        endedAtMs: Double = 0,
        ending: String? = nil,
        description: String? = nil,
        summary: String? = nil,
        turns: [VoiceCallTurn] = [],
        turnCount: Int? = nil
    ) {
        self.callId = callId
        self.durationMs = durationMs
        self.startedAtMs = startedAtMs
        self.endedAtMs = endedAtMs
        self.ending = ending
        self.description = description
        self.summary = summary
        self.turns = turns
        self.turnCount = turnCount
    }

    public init?(json: JSONValue, fallbackId: String = "") {
        guard json.object != nil else { return nil }
        let turnsArr = (json["turns"]?.array ?? []).enumerated().compactMap { idx, item in
            VoiceCallTurn(json: item, fallbackId: "\(fallbackId)-t\(idx)")
        }
        self.init(
            callId: json["callId"]?.text ?? json["id"]?.text ?? fallbackId,
            durationMs: json["durationMs"]?.double ?? 0,
            startedAtMs: json["startedAtMs"]?.double ?? 0,
            endedAtMs: json["endedAtMs"]?.double ?? 0,
            ending: json["ending"]?.text,
            description: json["description"]?.text,
            summary: json["summary"]?.text,
            turns: turnsArr,
            turnCount: json["turnCount"]?.int
        )
    }

    enum CodingKeys: String, CodingKey {
        case callId, durationMs, startedAtMs, endedAtMs, ending, description, summary, turns, turnCount
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            callId: try c.decodeIfPresent(String.self, forKey: .callId) ?? "",
            durationMs: try c.decodeIfPresent(Double.self, forKey: .durationMs) ?? 0,
            startedAtMs: try c.decodeIfPresent(Double.self, forKey: .startedAtMs) ?? 0,
            endedAtMs: try c.decodeIfPresent(Double.self, forKey: .endedAtMs) ?? 0,
            ending: try c.decodeIfPresent(String.self, forKey: .ending),
            description: try c.decodeIfPresent(String.self, forKey: .description),
            summary: try c.decodeIfPresent(String.self, forKey: .summary),
            turns: try c.decodeIfPresent([VoiceCallTurn].self, forKey: .turns) ?? [],
            turnCount: try c.decodeIfPresent(Int.self, forKey: .turnCount)
        )
    }
}

public struct VoiceCallReceipt: Sendable, Hashable, Codable, Identifiable {
    public var id: String { entryId.isEmpty ? callId : entryId }
    public var entryId: String
    public var callId: String
    public var durationMs: Double
    public var startedAtMs: Double
    public var endedAtMs: Double
    public var ending: String?
    public var summary: String?
    public var turns: [VoiceCallTurn]
    public var turnCount: Int?

    public init(
        entryId: String,
        callId: String,
        durationMs: Double,
        startedAtMs: Double,
        endedAtMs: Double,
        ending: String? = nil,
        summary: String? = nil,
        turns: [VoiceCallTurn] = [],
        turnCount: Int? = nil
    ) {
        self.entryId = entryId
        self.callId = callId
        self.durationMs = durationMs
        self.startedAtMs = startedAtMs
        self.endedAtMs = endedAtMs
        self.ending = ending
        self.summary = summary
        self.turns = turns
        self.turnCount = turnCount
    }
}

public struct RecordVoiceCallResponse: Sendable, Hashable, Codable {
    public var ok: Bool
    public var callId: String?
    public var entryId: String?

    public init(ok: Bool = true, callId: String? = nil, entryId: String? = nil) {
        self.ok = ok
        self.callId = callId
        self.entryId = entryId
    }

    public init(json: JSONValue) {
        self.init(
            ok: json["ok"]?.bool ?? true,
            callId: json["callId"]?.text,
            entryId: json["entryId"]?.text
        )
    }
}

// MARK: - Account, Devices, Messages, Link Previews, Suggestions & Notifications DTOs (Round 7)

public struct ProfileResponse: Sendable, Hashable, Codable {
    public var displayName: String
    public var avatarDataUrl: String?
    public var updatedAtMs: Double
    public var id: String?
    public var username: String?
    public var role: String?
    public var hostName: String?
    public var updatedAt: String?

    public init(
        displayName: String = "",
        avatarDataUrl: String? = nil,
        updatedAtMs: Double = 0,
        id: String? = nil,
        username: String? = nil,
        role: String? = nil,
        hostName: String? = nil,
        updatedAt: String? = nil
    ) {
        self.displayName = displayName
        self.avatarDataUrl = avatarDataUrl
        self.updatedAtMs = updatedAtMs
        self.id = id
        self.username = username
        self.role = role
        self.hostName = hostName
        self.updatedAt = updatedAt
    }

    public init(json: JSONValue) {
        let target = json["profile"] ?? json
        self.init(
            displayName: target["displayName"]?.string ?? "",
            avatarDataUrl: target["avatarDataUrl"]?.text,
            updatedAtMs: target["updatedAtMs"]?.double ?? 0,
            id: target["id"]?.text,
            username: target["username"]?.text,
            role: target["role"]?.text,
            hostName: target["hostName"]?.text,
            updatedAt: target["updatedAt"]?.text
        )
    }
}

public struct ChangePasswordResponse: Sendable, Hashable, Codable {
    public var ok: Bool
    public var revokedDevicesCount: Int

    public init(ok: Bool = true, revokedDevicesCount: Int = 0) {
        self.ok = ok
        self.revokedDevicesCount = revokedDevicesCount
    }

    public init(json: JSONValue) {
        self.init(
            ok: json["ok"]?.bool ?? true,
            revokedDevicesCount: json["revokedDevicesCount"]?.int ?? 0
        )
    }
}

public struct DeviceInfo: Sendable, Hashable, Codable, Identifiable {
    public var id: String
    public var name: String
    public var platform: String
    public var lastSeenAt: Double
    public var lastSeenAtMs: Double
    public var createdAt: Double
    public var createdAtMs: Double
    public var isCurrent: Bool

    public var effectiveLastSeenMs: Double {
        lastSeenAtMs > 0 ? lastSeenAtMs : lastSeenAt
    }

    public init(
        id: String = "",
        name: String = "",
        platform: String = "",
        lastSeenAt: Double = 0,
        lastSeenAtMs: Double = 0,
        createdAt: Double = 0,
        createdAtMs: Double = 0,
        isCurrent: Bool = false
    ) {
        self.id = id
        self.name = name
        self.platform = platform
        self.lastSeenAt = lastSeenAt
        self.lastSeenAtMs = lastSeenAtMs
        self.createdAt = createdAt
        self.createdAtMs = createdAtMs
        self.isCurrent = isCurrent
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        self.init(
            id: id,
            name: json["name"]?.text ?? json["deviceName"]?.text ?? id,
            platform: json["platform"]?.text ?? "",
            lastSeenAt: json["lastSeenAt"]?.double ?? 0,
            lastSeenAtMs: json["lastSeenAtMs"]?.double ?? 0,
            createdAt: json["createdAt"]?.double ?? 0,
            createdAtMs: json["createdAtMs"]?.double ?? 0,
            isCurrent: json["isCurrent"]?.bool ?? false
        )
    }
}

public struct EditMessageResponse: Sendable, Hashable {
    public var ok: Bool
    public var agentId: String
    public var entry: TranscriptEntry?
    public var rerun: Bool
    public var branchedIds: [String]

    public init(ok: Bool = true, agentId: String = "", entry: TranscriptEntry? = nil, rerun: Bool = true, branchedIds: [String] = []) {
        self.ok = ok
        self.agentId = agentId
        self.entry = entry
        self.rerun = rerun
        self.branchedIds = branchedIds
    }

    public init(json: JSONValue) {
        self.init(
            ok: json["ok"]?.bool ?? true,
            agentId: json["agentId"]?.string ?? "",
            entry: json["entry"].flatMap { TranscriptNormaliser.normalise($0) },
            rerun: json["rerun"]?.bool ?? true,
            branchedIds: json["branchedIds"]?.array?.compactMap(\.string) ?? []
        )
    }
}

public struct RegenerateMessageResponse: Sendable, Hashable, Codable {
    public var ok: Bool
    public var accepted: Bool
    public var agentId: String
    public var branchedIds: [String]

    public init(ok: Bool = true, accepted: Bool = true, agentId: String = "", branchedIds: [String] = []) {
        self.ok = ok
        self.accepted = accepted
        self.agentId = agentId
        self.branchedIds = branchedIds
    }

    public init(json: JSONValue) {
        self.init(
            ok: json["ok"]?.bool ?? true,
            accepted: json["accepted"]?.bool ?? true,
            agentId: json["agentId"]?.string ?? "",
            branchedIds: json["branchedIds"]?.array?.compactMap(\.string) ?? []
        )
    }
}

public struct BranchConversationResponse: Sendable, Hashable {
    public var ok: Bool
    public var agent: AgentSummary?
    public var transcript: [TranscriptEntry]

    public init(ok: Bool = true, agent: AgentSummary? = nil, transcript: [TranscriptEntry] = []) {
        self.ok = ok
        self.agent = agent
        self.transcript = transcript
    }

    public init(json: JSONValue) {
        self.init(
            ok: json["ok"]?.bool ?? true,
            agent: json["agent"].flatMap(AgentSummary.init(json:)),
            transcript: (json["transcript"]?.array ?? []).compactMap { TranscriptNormaliser.normalise($0) }
        )
    }
}

public struct LinkPreviewData: Sendable, Hashable, Codable {
    public var url: String
    public var canonicalUrl: String
    public var title: String
    public var description: String
    public var siteName: String
    public var hostname: String
    public var imageDataUrl: String?
    public var faviconDataUrl: String?
    public var fetchedAt: Double

    public init(
        url: String = "",
        canonicalUrl: String = "",
        title: String = "",
        description: String = "",
        siteName: String = "",
        hostname: String = "",
        imageDataUrl: String? = nil,
        faviconDataUrl: String? = nil,
        fetchedAt: Double = 0
    ) {
        self.url = url
        self.canonicalUrl = canonicalUrl
        self.title = title
        self.description = description
        self.siteName = siteName
        self.hostname = hostname
        self.imageDataUrl = imageDataUrl
        self.faviconDataUrl = faviconDataUrl
        self.fetchedAt = fetchedAt
    }

    public init?(json: JSONValue) {
        guard json.object != nil else { return nil }
        self.init(
            url: json["url"]?.string ?? "",
            canonicalUrl: json["canonicalUrl"]?.string ?? "",
            title: json["title"]?.string ?? "",
            description: json["description"]?.string ?? "",
            siteName: json["siteName"]?.string ?? "",
            hostname: json["hostname"]?.string ?? "",
            imageDataUrl: json["imageDataUrl"]?.text ?? json["imageUrl"]?.text ?? json["image"]?.text ?? json["ogImage"]?.text,
            faviconDataUrl: json["faviconDataUrl"]?.text ?? json["faviconUrl"]?.text ?? json["favicon"]?.text ?? json["icon"]?.text,
            fetchedAt: json["fetchedAt"]?.double ?? 0
        )
    }
}

public struct LinkPreviewResponse: Sendable, Hashable, Codable {
    public var ok: Bool
    public var cached: Bool
    public var preview: LinkPreviewData?

    public init(ok: Bool = true, cached: Bool = false, preview: LinkPreviewData? = nil) {
        self.ok = ok
        self.cached = cached
        self.preview = preview
    }

    public init(json: JSONValue) {
        self.init(
            ok: json["ok"]?.bool ?? true,
            cached: json["cached"]?.bool ?? false,
            preview: json["preview"].flatMap(LinkPreviewData.init(json:))
        )
    }
}

public struct QuickPhrase: Sendable, Hashable, Codable, Identifiable {
    public var id: String
    public var text: String

    public init(id: String, text: String) {
        self.id = id
        self.text = text
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        self.init(id: id, text: json["text"]?.string ?? "")
    }
}

/// Accepts BOTH ISO-8601 strings (e.g. `"2026-12-13T09:20:24.071Z"`) AND numeric epoch values (`1734076000000`)
/// during JSON decoding without ever failing.
public struct FlexibleTimestamp: Sendable, Hashable, Codable {
    public var rawString: String
    public var epochMs: Double?

    public init(rawString: String, epochMs: Double? = nil) {
        self.rawString = rawString
        if let epochMs {
            self.epochMs = epochMs
        } else {
            self.epochMs = Self.parseEpochMs(from: rawString)
        }
    }

    public init(epochMs: Double) {
        if epochMs.rounded() == epochMs {
            self.rawString = String(Int64(epochMs))
        } else {
            self.rawString = String(epochMs)
        }
        self.epochMs = epochMs
    }

    public init?(json: JSONValue?) {
        guard let json, !json.isNull else { return nil }
        if let str = json.string, !str.isEmpty {
            self.init(rawString: str)
        } else if let num = json.double {
            self.init(epochMs: num)
        } else {
            return nil
        }
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.singleValueContainer()
        if let str = try? c.decode(String.self) {
            self.init(rawString: str)
        } else if let intVal = try? c.decode(Int64.self) {
            self.init(rawString: String(intVal), epochMs: Double(intVal))
        } else if let dblVal = try? c.decode(Double.self) {
            self.init(epochMs: dblVal)
        } else {
            throw DecodingError.typeMismatch(
                FlexibleTimestamp.self,
                DecodingError.Context(codingPath: decoder.codingPath, debugDescription: "Expected String or numeric epoch timestamp")
            )
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.singleValueContainer()
        try c.encode(rawString)
    }

    private nonisolated(unsafe) static let isoFracFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()
    private nonisolated(unsafe) static let isoPlainFormatter: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()
    private static let isoLock = NSLock()

    static func parseEpochMsShared(from raw: String) -> Double? {
        isoLock.lock()
        defer { isoLock.unlock() }
        if let date = isoFracFormatter.date(from: raw) {
            return date.timeIntervalSince1970 * 1000.0
        }
        if let date = isoPlainFormatter.date(from: raw) {
            return date.timeIntervalSince1970 * 1000.0
        }
        return nil
    }

    private static func parseEpochMs(from raw: String) -> Double? {
        if let numeric = Double(raw) { return numeric }
        return parseEpochMsShared(from: raw)
    }
}

public struct SuggestionSettings: Sendable, Hashable, Codable {
    public var enabled: Bool
    public var aiEnabled: Bool
    public var completionEnabled: Bool
    public var learningEnabled: Bool
    public var localCompletionEnabled: Bool
    public var displayStyle: String
    public var quickPhrases: [QuickPhrase]
    public var updatedAt: FlexibleTimestamp?

    public init(
        enabled: Bool = true,
        aiEnabled: Bool = true,
        completionEnabled: Bool = true,
        learningEnabled: Bool = true,
        localCompletionEnabled: Bool = true,
        displayStyle: String = "strip",
        quickPhrases: [QuickPhrase] = [],
        updatedAt: FlexibleTimestamp? = nil
    ) {
        self.enabled = enabled
        self.aiEnabled = aiEnabled
        self.completionEnabled = completionEnabled
        self.learningEnabled = learningEnabled
        self.localCompletionEnabled = localCompletionEnabled
        self.displayStyle = displayStyle == "popover" ? "popover" : "strip"
        self.quickPhrases = quickPhrases
        self.updatedAt = updatedAt
    }

    public init(json: JSONValue) {
        self.init(
            enabled: json["enabled"]?.bool ?? true,
            aiEnabled: json["aiEnabled"]?.bool ?? true,
            completionEnabled: json["completionEnabled"]?.bool ?? true,
            learningEnabled: json["learningEnabled"]?.bool ?? true,
            localCompletionEnabled: json["localCompletionEnabled"]?.bool ?? true,
            displayStyle: json["displayStyle"]?.text == "popover" ? "popover" : "strip",
            quickPhrases: (json["quickPhrases"]?.array ?? []).compactMap(QuickPhrase.init(json:)),
            updatedAt: FlexibleTimestamp(json: json["updatedAt"])
        )
    }

    enum CodingKeys: String, CodingKey {
        case enabled, aiEnabled, completionEnabled, learningEnabled, localCompletionEnabled, displayStyle, quickPhrases, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            enabled: try c.decodeIfPresent(Bool.self, forKey: .enabled) ?? true,
            aiEnabled: try c.decodeIfPresent(Bool.self, forKey: .aiEnabled) ?? true,
            completionEnabled: try c.decodeIfPresent(Bool.self, forKey: .completionEnabled) ?? true,
            learningEnabled: try c.decodeIfPresent(Bool.self, forKey: .learningEnabled) ?? true,
            localCompletionEnabled: try c.decodeIfPresent(Bool.self, forKey: .localCompletionEnabled) ?? true,
            displayStyle: try c.decodeIfPresent(String.self, forKey: .displayStyle) ?? "strip",
            quickPhrases: try c.decodeIfPresent([QuickPhrase].self, forKey: .quickPhrases) ?? [],
            updatedAt: try c.decodeIfPresent(FlexibleTimestamp.self, forKey: .updatedAt)
        )
    }
}

public struct QuickPhrasesResponse: Sendable, Hashable, Codable {
    public var ok: Bool
    public var quickPhrases: [QuickPhrase]
    public var updatedAt: FlexibleTimestamp?

    public init(ok: Bool = true, quickPhrases: [QuickPhrase] = [], updatedAt: FlexibleTimestamp? = nil) {
        self.ok = ok
        self.quickPhrases = quickPhrases
        self.updatedAt = updatedAt
    }

    public init(json: JSONValue) {
        self.init(
            ok: json["ok"]?.bool ?? true,
            quickPhrases: (json["quickPhrases"]?.array ?? []).compactMap(QuickPhrase.init(json:)),
            updatedAt: FlexibleTimestamp(json: json["updatedAt"])
        )
    }

    enum CodingKeys: String, CodingKey {
        case ok, quickPhrases, updatedAt
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.init(
            ok: try c.decodeIfPresent(Bool.self, forKey: .ok) ?? true,
            quickPhrases: try c.decodeIfPresent([QuickPhrase].self, forKey: .quickPhrases) ?? [],
            updatedAt: try c.decodeIfPresent(FlexibleTimestamp.self, forKey: .updatedAt)
        )
    }
}

public enum NotificationSoundCatalog {
    public static let defaultSoundId = "ping-1-open-blip"
    public static let builtinIds: [String] = [
        "ping-1-open-blip",
        "ping-2-tick",
        "ping-3-double-tick",
        "ping-4-chime-a",
        "ping-5-chime-b",
    ]

    public static func normalize(_ raw: String?) -> String {
        guard let raw else { return defaultSoundId }
        let norm = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: "_", with: "-")
        switch norm {
        case "ping-1-open-blip", "1-open-blip": return "ping-1-open-blip"
        case "ping-2-tick", "2-tick": return "ping-2-tick"
        case "ping-3-double-tick", "3-double-tick": return "ping-3-double-tick"
        case "ping-4-chime-a", "4-chime-a": return "ping-4-chime-a"
        case "ping-5-chime-b", "5-chime-b": return "ping-5-chime-b"
        case "custom": return "custom"
        default: return defaultSoundId
        }
    }
}

public struct NotificationSettings: Sendable, Hashable, Codable {
    public var frequency: String
    public var sound: String
    public var playSound: Bool
    public var hasSoundField: Bool
    public var hasPlaySoundField: Bool

    public init(
        frequency: String = "every-reply",
        sound: String = NotificationSoundCatalog.defaultSoundId,
        playSound: Bool = true,
        hasSoundField: Bool = false,
        hasPlaySoundField: Bool = false
    ) {
        self.frequency = frequency
        self.sound = NotificationSoundCatalog.normalize(sound)
        self.playSound = playSound
        self.hasSoundField = hasSoundField
        self.hasPlaySoundField = hasPlaySoundField
    }

    public init(json: JSONValue) {
        let rawSound = json["sound"]?.text
        let rawPlaySound = json["playSound"]?.bool
        self.init(
            frequency: json["frequency"]?.text ?? "every-reply",
            sound: rawSound ?? NotificationSoundCatalog.defaultSoundId,
            playSound: rawPlaySound ?? true,
            hasSoundField: rawSound != nil,
            hasPlaySoundField: rawPlaySound != nil
        )
    }

    enum CodingKeys: String, CodingKey {
        case frequency, sound, playSound
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawSound = try c.decodeIfPresent(String.self, forKey: .sound)
        let rawPlaySound = try c.decodeIfPresent(Bool.self, forKey: .playSound)
        self.init(
            frequency: try c.decodeIfPresent(String.self, forKey: .frequency) ?? "every-reply",
            sound: rawSound ?? NotificationSoundCatalog.defaultSoundId,
            playSound: rawPlaySound ?? true,
            hasSoundField: rawSound != nil,
            hasPlaySoundField: rawPlaySound != nil
        )
    }
}

// MARK: - Multi-Account DTO (Round 16)

public struct SavedAccount: Sendable, Codable, Identifiable, Equatable {
    public var id: String
    public var hostUrl: String
    public var username: String
    public var displayName: String
    public var customLabel: String
    public var role: String
    public var deviceId: String
    public var avatarDataUrl: String?
    public var updatedAtMs: Double
    public var tailcatLink: String?
    public var preferTailcat: Bool

    public init(
        id: String? = nil,
        hostUrl: String,
        username: String,
        displayName: String = "",
        customLabel: String = "",
        role: String = "",
        deviceId: String = "",
        avatarDataUrl: String? = nil,
        updatedAtMs: Double = Date().timeIntervalSince1970 * 1000,
        tailcatLink: String? = nil,
        preferTailcat: Bool = true
    ) {
        self.id = id ?? Self.makeId(hostUrl: hostUrl, username: username)
        self.hostUrl = hostUrl
        self.username = username
        self.displayName = displayName
        self.customLabel = customLabel
        self.role = role
        self.deviceId = deviceId
        self.avatarDataUrl = avatarDataUrl
        self.updatedAtMs = updatedAtMs
        self.tailcatLink = tailcatLink
        self.preferTailcat = preferTailcat
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let hostUrl = try c.decode(String.self, forKey: .hostUrl)
        let username = try c.decode(String.self, forKey: .username)
        self.id = (try c.decodeIfPresent(String.self, forKey: .id)) ?? Self.makeId(hostUrl: hostUrl, username: username)
        self.hostUrl = hostUrl
        self.username = username
        self.displayName = (try c.decodeIfPresent(String.self, forKey: .displayName)) ?? ""
        self.customLabel = (try c.decodeIfPresent(String.self, forKey: .customLabel)) ?? ""
        self.role = (try c.decodeIfPresent(String.self, forKey: .role)) ?? ""
        self.deviceId = (try c.decodeIfPresent(String.self, forKey: .deviceId)) ?? ""
        self.avatarDataUrl = try c.decodeIfPresent(String.self, forKey: .avatarDataUrl)
        self.updatedAtMs = (try c.decodeIfPresent(Double.self, forKey: .updatedAtMs)) ?? 0
        self.tailcatLink = try c.decodeIfPresent(String.self, forKey: .tailcatLink)
        self.preferTailcat = (try c.decodeIfPresent(Bool.self, forKey: .preferTailcat)) ?? true
    }

    public static func makeId(hostUrl: String, username: String) -> String {
        let cleanHost = hostUrl
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let cleanUser = username.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return "\(cleanUser)@\(cleanHost)"
    }

    public var effectiveTitle: String {
        let lbl = customLabel.trimmingCharacters(in: .whitespacesAndNewlines)
        if !lbl.isEmpty { return lbl }
        let disp = displayName.trimmingCharacters(in: .whitespacesAndNewlines)
        if !disp.isEmpty { return disp }
        if !username.isEmpty { return username }
        return URL(string: hostUrl)?.host ?? hostUrl
    }

    public var metaLine: String {
        var parts: [String] = []
        if !username.isEmpty { parts.append("@\(username)") }
        parts.append(hostUrl)
        return parts.joined(separator: " · ")
    }
}

// MARK: - Unified Plugin Platform & Declarative UI Slot DTOs (Round 16)

public struct PluginI18nText: Sendable, Hashable, Codable {
    public var zh: String
    public var en: String

    public init(zh: String, en: String) {
        self.zh = zh
        self.en = en
    }

    public init?(json: JSONValue?) {
        guard let json, !json.isNull else { return nil }
        if let str = json.string {
            self.init(zh: str, en: str)
            return
        }
        let zh = json["zh"]?.text ?? json["en"]?.text ?? ""
        let en = json["en"]?.text ?? json["zh"]?.text ?? ""
        guard !zh.isEmpty || !en.isEmpty else { return nil }
        self.init(zh: zh, en: en)
    }

    public var localized: String {
        L10n.isChinese ? (zh.isEmpty ? en : zh) : (en.isEmpty ? zh : en)
    }
}

public enum PluginSlotLocation {
    public static let homeBanner = "home.banner"
    public static let chatBanner = "chat.banner"
    public static let chatHeaderActions = "chat.header.actions"
    public static let chatComposerActions = "chat.composer.actions"
    public static let botDetailSections = "botDetail.sections"
    public static let settingsPanel = "settings.panel"
    public static let messageCard = "message.card"
}

public struct PluginStatItem: Sendable, Hashable {
    public var label: PluginI18nText
    public var value: String
    public var delta: String?
    public var tone: String

    public init(label: PluginI18nText, value: String, delta: String? = nil, tone: String = "default") {
        self.label = label
        self.value = value
        self.delta = delta
        self.tone = tone
    }

    public init?(json: JSONValue) {
        guard let label = PluginI18nText(json: json["label"]) else { return nil }
        let val: String = {
            if let s = json["value"]?.string { return s }
            if let i = json["value"]?.int { return "\(i)" }
            if let d = json["value"]?.double { return String(format: "%.1f", d) }
            return "0"
        }()
        self.init(
            label: label,
            value: val,
            delta: json["delta"]?.text,
            tone: json["tone"]?.text ?? "default"
        )
    }
}

public struct PluginKVItem: Sendable, Hashable {
    public var key: PluginI18nText
    public var value: String

    public init(key: PluginI18nText, value: String) {
        self.key = key
        self.value = value
    }

    public init?(json: JSONValue) {
        guard let key = PluginI18nText(json: json["key"]) else { return nil }
        self.init(key: key, value: json["value"]?.string ?? "")
    }
}

public struct PluginTabItem: Sendable, Hashable, Identifiable {
    public var id: String
    public var label: PluginI18nText
    public var body: PluginWidgetPayload

    public init(id: String, label: PluginI18nText, body: PluginWidgetPayload) {
        self.id = id
        self.label = label
        self.body = body
    }
}

public struct PluginFormField: Sendable, Hashable, Identifiable {
    public var id: String { key }
    public var key: String
    public var label: PluginI18nText
    public var type: String // "string" | "boolean" | "select" | "number"
    public var placeholder: String?
    public var options: [String]
    public var defaultValue: JSONValue?
    public var required: Bool

    public init(
        key: String,
        label: PluginI18nText,
        type: String = "string",
        placeholder: String? = nil,
        options: [String] = [],
        defaultValue: JSONValue? = nil,
        required: Bool = false
    ) {
        self.key = key
        self.label = label
        self.type = type
        self.placeholder = placeholder
        self.options = options
        self.defaultValue = defaultValue
        self.required = required
    }

    public init?(json: JSONValue) {
        guard let key = json["key"]?.text, !key.isEmpty else { return nil }
        let label = PluginI18nText(json: json["label"]) ?? PluginI18nText(zh: key, en: key)
        let options = (json["options"]?.array ?? []).compactMap(\.text)
        self.init(
            key: key,
            label: label,
            type: json["type"]?.text ?? "string",
            placeholder: json["placeholder"]?.text,
            options: options,
            defaultValue: json["defaultValue"],
            required: json["required"]?.bool ?? false
        )
    }
}

public struct PluginButtonItem: Sendable, Hashable, Identifiable {
    public var id: String
    public var label: PluginI18nText
    public var actionId: String
    public var payload: [String: JSONValue]
    public var style: String // "primary" | "secondary" | "danger"
    public var insertText: String?

    public init(
        id: String,
        label: PluginI18nText,
        actionId: String,
        payload: [String: JSONValue] = [:],
        style: String = "secondary",
        insertText: String? = nil
    ) {
        self.id = id
        self.label = label
        self.actionId = actionId
        self.payload = payload
        self.style = style
        self.insertText = insertText
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty,
              let label = PluginI18nText(json: json["label"]),
              let actionId = json["actionId"]?.text else { return nil }
        self.init(
            id: id,
            label: label,
            actionId: actionId,
            payload: json["payload"]?.object ?? [:],
            style: json["style"]?.text ?? "secondary",
            insertText: json["insertText"]?.string
        )
    }
}

public indirect enum PluginWidgetPayload: Sendable, Hashable {
    case statGrid(title: PluginI18nText?, items: [PluginStatItem])
    case kvList(title: PluginI18nText?, items: [PluginKVItem])
    case progress(label: PluginI18nText, value: Double, max: Double, unit: String?, hint: PluginI18nText?)
    case tabs(activeTabId: String?, tabs: [PluginTabItem])
    case markdown(title: PluginI18nText?, content: String)
    case form(title: PluginI18nText?, actionId: String, submitLabel: PluginI18nText?, fields: [PluginFormField])
    case buttonRow(title: PluginI18nText?, buttons: [PluginButtonItem])

    public init?(json: JSONValue?) {
        guard let json, let type = json["type"]?.text else { return nil }
        switch type {
        case "stat_grid":
            let items = (json["items"]?.array ?? []).compactMap(PluginStatItem.init(json:))
            self = .statGrid(title: PluginI18nText(json: json["title"]), items: items)
        case "kv_list":
            let items = (json["items"]?.array ?? []).compactMap(PluginKVItem.init(json:))
            self = .kvList(title: PluginI18nText(json: json["title"]), items: items)
        case "progress":
            let label = PluginI18nText(json: json["label"]) ?? PluginI18nText(zh: "进度", en: "Progress")
            let val = json["value"]?.double ?? 0
            let maxVal = max(0.0001, json["max"]?.double ?? 100)
            self = .progress(
                label: label,
                value: val,
                max: maxVal,
                unit: json["unit"]?.text,
                hint: PluginI18nText(json: json["hint"])
            )
        case "tabs":
            let tabs: [PluginTabItem] = (json["tabs"]?.array ?? []).compactMap { tab in
                guard let id = tab["id"]?.text,
                      let label = PluginI18nText(json: tab["label"]),
                      let body = PluginWidgetPayload(json: tab["body"]) else { return nil }
                return PluginTabItem(id: id, label: label, body: body)
            }
            self = .tabs(activeTabId: json["activeTabId"]?.text, tabs: tabs)
        case "markdown":
            self = .markdown(
                title: PluginI18nText(json: json["title"]),
                content: json["content"]?.string ?? ""
            )
        case "form":
            let actionId = json["actionId"]?.text ?? "submit"
            let fields = (json["fields"]?.array ?? []).compactMap(PluginFormField.init(json:))
            self = .form(
                title: PluginI18nText(json: json["title"]),
                actionId: actionId,
                submitLabel: PluginI18nText(json: json["submitLabel"]),
                fields: fields
            )
        case "button_row":
            let buttons = (json["buttons"]?.array ?? []).compactMap(PluginButtonItem.init(json:))
            self = .buttonRow(title: PluginI18nText(json: json["title"]), buttons: buttons)
        default:
            return nil
        }
    }
}

public struct PluginRuntimeSlotItem: Sendable, Hashable, Identifiable {
    public var id: String { "\(pluginId):\(slotDefId)" }
    public var pluginId: String
    public var pluginName: PluginI18nText
    public var slotDefId: String
    public var slot: String
    public var title: PluginI18nText
    public var kind: String // "widget" | "button" | "badge"
    public var icon: String?
    public var badgeText: PluginI18nText?
    public var widget: PluginWidgetPayload?
    public var actionId: String?

    public init(
        pluginId: String,
        pluginName: PluginI18nText,
        slotDefId: String,
        slot: String,
        title: PluginI18nText,
        kind: String,
        icon: String? = nil,
        badgeText: PluginI18nText? = nil,
        widget: PluginWidgetPayload? = nil,
        actionId: String? = nil
    ) {
        self.pluginId = pluginId
        self.pluginName = pluginName
        self.slotDefId = slotDefId
        self.slot = slot
        self.title = title
        self.kind = kind
        self.icon = icon
        self.badgeText = badgeText
        self.widget = widget
        self.actionId = actionId
    }

    public init?(json: JSONValue) {
        guard let pluginId = json["pluginId"]?.text,
              let slotDefId = json["slotDefId"]?.text,
              let slot = json["slot"]?.text else { return nil }
        let pluginName = PluginI18nText(json: json["pluginName"]) ?? PluginI18nText(zh: pluginId, en: pluginId)
        let title = PluginI18nText(json: json["title"]) ?? pluginName
        self.init(
            pluginId: pluginId,
            pluginName: pluginName,
            slotDefId: slotDefId,
            slot: slot,
            title: title,
            kind: json["kind"]?.text ?? "widget",
            icon: json["icon"]?.text,
            badgeText: PluginI18nText(json: json["badgeText"]),
            widget: PluginWidgetPayload(json: json["widget"]),
            actionId: json["actionId"]?.text
        )
    }
}

public struct PluginSlashCommand: Sendable, Hashable, Identifiable {
    public var id: String { "\(pluginId):\(command)" }
    public var pluginId: String
    public var pluginName: PluginI18nText
    public var command: String
    public var title: PluginI18nText
    public var description: PluginI18nText
    public var actionId: String?
    public var insertText: String?

    public init?(json: JSONValue) {
        guard let pluginId = json["pluginId"]?.text,
              let command = json["command"]?.text else { return nil }
        let pluginName = PluginI18nText(json: json["pluginName"]) ?? PluginI18nText(zh: pluginId, en: pluginId)
        let title = PluginI18nText(json: json["title"]) ?? PluginI18nText(zh: command, en: command)
        let description = PluginI18nText(json: json["description"]) ?? title
        self.pluginId = pluginId
        self.pluginName = pluginName
        self.command = command
        self.title = title
        self.description = description
        self.actionId = json["actionId"]?.text
        self.insertText = json["insertText"]?.string
    }
}

public struct PluginConfigField: Sendable, Hashable, Identifiable {
    public var id: String { key }
    public var key: String
    public var label: PluginI18nText
    public var type: String // "string" | "boolean" | "select"
    public var options: [String]
    public var defaultValue: JSONValue?

    public init?(json: JSONValue) {
        guard let key = json["key"]?.text, !key.isEmpty else { return nil }
        self.key = key
        self.label = PluginI18nText(json: json["label"]) ?? PluginI18nText(zh: key, en: key)
        self.type = json["type"]?.text ?? "string"
        self.options = (json["options"]?.array ?? []).compactMap(\.text)
        self.defaultValue = json["defaultValue"]
    }
}

public struct PluginActionResult: Sendable {
    public var ok: Bool
    public var toast: PluginI18nText?
    public var insertText: String?
    public var openPanelUrl: String?
    public var widget: PluginWidgetPayload?
    public var data: JSONValue?

    public init(json: JSONValue) {
        self.ok = json["ok"]?.bool ?? true
        self.toast = PluginI18nText(json: json["toast"])
        self.insertText = json["insertText"]?.string
        self.openPanelUrl = json["openPanelUrl"]?.text
        self.widget = PluginWidgetPayload(json: json["widget"])
        self.data = json["data"]
    }
}

public struct MarketplacePlugin: Sendable, Identifiable, Hashable {
    public var id: String
    public var name: PluginI18nText
    public var description: PluginI18nText
    public var version: String
    public var author: String
    public var icon: String
    public var category: String
    public var builtin: Bool
    public var installed: Bool
    public var enabled: Bool
    public var machineId: String?
    public var permissions: [String]
    public var config: [String: JSONValue]
    public var configSchema: [PluginConfigField]
    public var hasUi: Bool
    public var toolsCount: Int
    public var slashCommandsCount: Int
    public var slotsCount: Int

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        self.id = id
        self.name = PluginI18nText(json: json["name"]) ?? PluginI18nText(zh: id, en: id)
        self.description = PluginI18nText(json: json["description"]) ?? PluginI18nText(zh: "", en: "")
        self.version = json["version"]?.text ?? "1.0.0"
        self.author = json["author"]?.text ?? "RokBot"
        self.icon = json["icon"]?.text ?? "puzzle"
        self.category = json["category"]?.text ?? "productivity"
        self.builtin = json["builtin"]?.bool ?? false
        self.installed = json["installed"]?.bool ?? false
        self.enabled = json["enabled"]?.bool ?? self.installed
        self.machineId = json["machineId"]?.text
        self.permissions = (json["permissions"]?.array ?? []).compactMap(\.text)
        self.config = json["config"]?.object ?? [:]
        self.configSchema = (json["configSchema"]?.array ?? []).compactMap(PluginConfigField.init(json:))
        self.hasUi = json["hasUi"]?.bool ?? false
        self.toolsCount = (json["tools"]?.array ?? []).count
        self.slashCommandsCount = (json["slashCommands"]?.array ?? []).count
        self.slotsCount = (json["slots"]?.array ?? []).count
    }
}

public struct InstalledPluginInfo: Sendable, Identifiable, Hashable {
    public var id: String
    public var name: PluginI18nText
    public var description: PluginI18nText
    public var icon: String
    public var category: String
    public var version: String
    public var author: String
    public var removable: Bool
    public var enabled: Bool
    public var hasUi: Bool
    public var source: String
    public var permissions: [String]
    public var config: [String: JSONValue]
    public var configSchema: [PluginConfigField]

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        self.id = id
        let fallbackName = json["name"]?.text ?? id
        let fallbackDesc = json["description"]?.text ?? ""
        self.name = PluginI18nText(json: json["nameI18n"]) ?? PluginI18nText(zh: fallbackName, en: fallbackName)
        self.description = PluginI18nText(json: json["descriptionI18n"]) ?? PluginI18nText(zh: fallbackDesc, en: fallbackDesc)
        self.icon = json["icon"]?.text ?? "puzzle"
        self.category = json["category"]?.text ?? "productivity"
        self.version = json["version"]?.text ?? "1.0.0"
        self.author = json["author"]?.text ?? "RokBot"
        self.removable = json["removable"]?.bool ?? true
        self.enabled = json["enabled"]?.bool ?? false
        self.hasUi = json["hasUi"]?.bool ?? false
        self.source = json["source"]?.text ?? "marketplace"
        self.permissions = (json["permissions"]?.array ?? []).compactMap(\.text)
        self.config = json["config"]?.object ?? [:]
        self.configSchema = (json["manifest"]?["configSchema"]?.array ?? []).compactMap(PluginConfigField.init(json:))
    }
}

public struct PluginRuntimeWorkbenchTab: Sendable, Hashable, Identifiable {
    public var id: String
    public var pluginId: String
    public var pluginName: PluginI18nText
    public var title: PluginI18nText
    public var icon: String?
    public var renderMode: String
    public var componentId: String?
    public var entryUrl: String?
    public var uiPath: String?
    public var keepAlive: Bool
    public var order: Int

    public init(
        id: String,
        pluginId: String,
        pluginName: PluginI18nText = PluginI18nText(zh: "", en: ""),
        title: PluginI18nText,
        icon: String? = nil,
        renderMode: String = "iframe",
        componentId: String? = nil,
        entryUrl: String? = nil,
        uiPath: String? = nil,
        keepAlive: Bool = true,
        order: Int = 100
    ) {
        self.id = id
        self.pluginId = pluginId
        self.pluginName = pluginName
        self.title = title
        self.icon = icon
        self.renderMode = renderMode
        self.componentId = componentId
        self.entryUrl = entryUrl
        self.uiPath = uiPath
        self.keepAlive = keepAlive
        self.order = order
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty,
              let pluginId = json["pluginId"]?.text, !pluginId.isEmpty else { return nil }
        let title = PluginI18nText(json: json["title"]) ?? PluginI18nText(zh: id, en: id)
        let pluginName = PluginI18nText(json: json["pluginName"]) ?? title
        let path = json["uiPath"]?.text ?? json["entryUrl"]?.text
        self.init(
            id: id,
            pluginId: pluginId,
            pluginName: pluginName,
            title: title,
            icon: json["icon"]?.text,
            renderMode: json["renderMode"]?.text ?? "iframe",
            componentId: json["componentId"]?.text,
            entryUrl: json["entryUrl"]?.text ?? path,
            uiPath: path,
            keepAlive: json["keepAlive"]?.bool ?? true,
            order: json["order"]?.int ?? 100
        )
    }

    public var resolvedBasePath: String {
        if let uiPath, !uiPath.isEmpty { return uiPath }
        if let entryUrl, !entryUrl.isEmpty { return entryUrl }
        return "/plugins/\(pluginId)/"
    }
}

public struct PluginRuntimeDeepLink: Sendable, Hashable {
    public var pluginId: String
    public var pluginName: PluginI18nText
    public var pathPrefix: String
    public var openMode: String
    public var workbenchTabId: String?
    public var title: PluginI18nText?
    public var icon: String?

    public init(
        pluginId: String,
        pluginName: PluginI18nText = PluginI18nText(zh: "", en: ""),
        pathPrefix: String,
        openMode: String = "panel",
        workbenchTabId: String? = nil,
        title: PluginI18nText? = nil,
        icon: String? = nil
    ) {
        self.pluginId = pluginId
        self.pluginName = pluginName
        self.pathPrefix = pathPrefix
        self.openMode = openMode
        self.workbenchTabId = workbenchTabId
        self.title = title
        self.icon = icon
    }

    public init?(json: JSONValue) {
        guard let pluginId = json["pluginId"]?.text, !pluginId.isEmpty,
              let pathPrefix = json["pathPrefix"]?.text, !pathPrefix.isEmpty else { return nil }
        self.init(
            pluginId: pluginId,
            pluginName: PluginI18nText(json: json["pluginName"]) ?? PluginI18nText(zh: pluginId, en: pluginId),
            pathPrefix: pathPrefix,
            openMode: json["openMode"]?.text ?? "panel",
            workbenchTabId: json["workbenchTabId"]?.text,
            title: PluginI18nText(json: json["title"]),
            icon: json["icon"]?.text
        )
    }
}

public struct PluginRuntimePayload: Sendable {
    public var themeTokens: [String: String]
    public var slots: [String: [PluginRuntimeSlotItem]]
    public var workbenchTabs: [PluginRuntimeWorkbenchTab]
    public var hasExplicitWorkbenchTabs: Bool
    public var deepLinks: [PluginRuntimeDeepLink]
    public var slashCommands: [PluginSlashCommand]
    public var plugins: [InstalledPluginInfo]

    public init(
        themeTokens: [String: String] = [:],
        slots: [String: [PluginRuntimeSlotItem]] = [:],
        workbenchTabs: [PluginRuntimeWorkbenchTab] = [],
        hasExplicitWorkbenchTabs: Bool = false,
        deepLinks: [PluginRuntimeDeepLink] = [],
        slashCommands: [PluginSlashCommand] = [],
        plugins: [InstalledPluginInfo] = []
    ) {
        self.themeTokens = themeTokens
        self.slots = slots
        self.workbenchTabs = workbenchTabs
        self.hasExplicitWorkbenchTabs = hasExplicitWorkbenchTabs
        self.deepLinks = deepLinks
        self.slashCommands = slashCommands
        self.plugins = plugins
    }

    public init(json: JSONValue) {
        var tokens: [String: String] = [:]
        for (k, v) in (json["themeTokens"]?.object ?? [:]) {
            if let str = v.text { tokens[k] = str }
        }
        var parsedSlots: [String: [PluginRuntimeSlotItem]] = [:]
        for (slotName, arrVal) in (json["slots"]?.object ?? [:]) {
            parsedSlots[slotName] = (arrVal.array ?? []).compactMap(PluginRuntimeSlotItem.init(json:))
        }
        let hasTabsKey = json["workbenchTabs"]?.array != nil
        let tabs = (json["workbenchTabs"]?.array ?? []).compactMap(PluginRuntimeWorkbenchTab.init(json:))
        let links = (json["deepLinks"]?.array ?? []).compactMap(PluginRuntimeDeepLink.init(json:))
        let cmds = (json["slashCommands"]?.array ?? []).compactMap(PluginSlashCommand.init(json:))
        let plugins = (json["plugins"]?.array ?? []).compactMap(InstalledPluginInfo.init(json:))
        self.init(
            themeTokens: tokens,
            slots: parsedSlots,
            workbenchTabs: tabs,
            hasExplicitWorkbenchTabs: hasTabsKey,
            deepLinks: links,
            slashCommands: cmds,
            plugins: plugins
        )
    }

    private static func canonicalPluginId(_ pluginId: String) -> String {
        pluginId == "coding-agents" ? "coding-workbench" : pluginId
    }

    public var normalizedWorkbenchTabs: [PluginRuntimeWorkbenchTab] {
        var disabledSet = Set<String>()
        var enabledSet = Set<String>()
        for p in plugins {
            let cid = Self.canonicalPluginId(p.id)
            if p.enabled {
                enabledSet.insert(p.id)
                enabledSet.insert(cid)
            } else {
                disabledSet.insert(p.id)
                disabledSet.insert(cid)
            }
        }

        let rawTabs: [PluginRuntimeWorkbenchTab]
        if hasExplicitWorkbenchTabs || !workbenchTabs.isEmpty {
            rawTabs = workbenchTabs.filter { tab in
                let cid = Self.canonicalPluginId(tab.pluginId)
                return !disabledSet.contains(tab.pluginId) && !disabledSet.contains(cid)
            }
        } else {
            var synth: [PluginRuntimeWorkbenchTab] = []
            if enabledSet.contains("agy-remote") {
                synth.append(
                    PluginRuntimeWorkbenchTab(
                        id: "agy-remote",
                        pluginId: "agy-remote",
                        pluginName: PluginI18nText(zh: "Antigravity 远程", en: "Antigravity Remote"),
                        title: PluginI18nText(zh: "Antigravity 远程", en: "Antigravity Remote"),
                        icon: "monitor",
                        renderMode: "iframe",
                        entryUrl: "/plugins/agy-remote/",
                        uiPath: "/plugins/agy-remote/",
                        keepAlive: true,
                        order: 10
                    )
                )
                synth.append(
                    PluginRuntimeWorkbenchTab(
                        id: "agy-lan-ports",
                        pluginId: "agy-remote",
                        pluginName: PluginI18nText(zh: "本地端口预览", en: "Local Port Preview"),
                        title: PluginI18nText(zh: "本地端口预览", en: "Local Port Preview"),
                        icon: "globe",
                        renderMode: "ports-grid",
                        keepAlive: true,
                        order: 30
                    )
                )
            }
            if enabledSet.contains("coding-workbench") {
                synth.append(
                    PluginRuntimeWorkbenchTab(
                        id: "coding-workbench",
                        pluginId: "coding-workbench",
                        pluginName: PluginI18nText(zh: "编码工作台", en: "Coding Workbench"),
                        title: PluginI18nText(zh: "编码工作台", en: "Coding Workbench"),
                        icon: "terminal",
                        renderMode: "native-component",
                        componentId: "coding-workbench",
                        keepAlive: true,
                        order: 20
                    )
                )
            }
            rawTabs = synth
        }

        return rawTabs.sorted { lhs, rhs in
            if lhs.order != rhs.order { return lhs.order < rhs.order }
            return lhs.id < rhs.id
        }
    }

    public var resolvedAccentHex: String? {
        if let hex = themeTokens["accentHex"], !hex.isEmpty { return hex }
        if let hex = themeTokens["--rok-blue-accent"], !hex.isEmpty { return hex }
        return nil
    }
}

// MARK: - AGY Remote & Coding Workbench DTOs

public struct AgyCaffeinateStatus: Sendable, Hashable {
    public var enabled: Bool
    public var pid: Int?
    public var since: Double?

    public init(enabled: Bool = false, pid: Int? = nil, since: Double? = nil) {
        self.enabled = enabled
        self.pid = pid
        self.since = since
    }

    public init(json: JSONValue?) {
        self.enabled = json?["enabled"]?.bool ?? false
        self.pid = json?["pid"]?.int
        self.since = json?["since"]?.double
    }
}

public struct AgyMachineInfo: Sendable, Hashable, Identifiable {
    public var id: String { machineId }
    public var machineId: String
    public var label: String
    public var platform: String
    public var hubOnline: Bool
    public var hubPort: Int?
    public var caffeinate: AgyCaffeinateStatus

    public init(
        machineId: String,
        label: String,
        platform: String = "",
        hubOnline: Bool = false,
        hubPort: Int? = nil,
        caffeinate: AgyCaffeinateStatus = AgyCaffeinateStatus()
    ) {
        self.machineId = machineId
        self.label = label
        self.platform = platform
        self.hubOnline = hubOnline
        self.hubPort = hubPort
        self.caffeinate = caffeinate
    }

    public init?(json: JSONValue) {
        guard let mid = json["machineId"]?.text, !mid.isEmpty else { return nil }
        self.machineId = mid
        self.label = json["label"]?.text ?? mid
        self.platform = json["platform"]?.text ?? ""
        self.hubOnline = json["hubOnline"]?.bool ?? false
        self.hubPort = json["hubPort"]?.int
        self.caffeinate = AgyCaffeinateStatus(json: json["caffeinate"])
    }
}

public struct AgyLanPortItem: Sendable, Hashable, Identifiable {
    public var id: Int { port }
    public var port: Int
    public var title: String?
    public var process: String?
    public var url: String?

    public init(port: Int, title: String? = nil, process: String? = nil, url: String? = nil) {
        self.port = port
        self.title = title
        self.process = process
        self.url = url
    }

    public init?(json: JSONValue) {
        guard let p = json["port"]?.int, p > 0 else { return nil }
        self.port = p
        self.title = json["title"]?.text ?? json["label"]?.text
        self.process = json["process"]?.text ?? json["command"]?.text
        self.url = json["url"]?.text
    }
}

public struct WorkbenchLaunchParams: Sendable, Hashable {
    public var tabId: String?
    public var machineId: String?
    public var conversationId: String?
    public var projectId: String?
    public var subPath: String?
    public var prompt: String?

    public init(
        tabId: String? = nil,
        machineId: String? = nil,
        conversationId: String? = nil,
        projectId: String? = nil,
        subPath: String? = nil,
        prompt: String? = nil
    ) {
        self.tabId = tabId
        self.machineId = machineId
        self.conversationId = conversationId
        self.projectId = projectId
        self.subPath = subPath
        self.prompt = prompt
    }
}

public struct WorkbenchProxyMachineInfo: Sendable, Hashable, Identifiable {
    public var id: String { machineId }
    public var machineId: String
    public var label: String
    public var platform: String
    public var hubOnline: Bool
    public var runningCount: Int
    public var waitingCount: Int
    public var transport: String

    public init(
        machineId: String,
        label: String,
        platform: String = "",
        hubOnline: Bool = true,
        runningCount: Int = 0,
        waitingCount: Int = 0,
        transport: String = "tunnel"
    ) {
        self.machineId = machineId
        self.label = label
        self.platform = platform
        self.hubOnline = hubOnline
        self.runningCount = runningCount
        self.waitingCount = waitingCount
        self.transport = transport
    }

    public init?(json: JSONValue) {
        guard let mid = json["machineId"]?.text, !mid.isEmpty else { return nil }
        self.machineId = mid
        self.label = json["label"]?.text ?? mid
        self.platform = json["platform"]?.text ?? ""
        self.hubOnline = json["hubOnline"]?.bool ?? true
        self.runningCount = json["runningCount"]?.int ?? 0
        self.waitingCount = json["waitingCount"]?.int ?? 0
        self.transport = json["transport"]?.text ?? "tunnel"
    }
}

public struct WorkbenchMachineInfo: Sendable, Hashable, Identifiable {
    public var id: String { machineId }
    public var machineId: String
    public var label: String
    public var platform: String
    public var source: String
    public var online: Bool

    public init(machineId: String, label: String, platform: String = "", source: String = "host", online: Bool = true) {
        self.machineId = machineId
        self.label = label
        self.platform = platform
        self.source = source
        self.online = online
    }

    public init?(json: JSONValue) {
        guard let mid = json["machineId"]?.text, !mid.isEmpty else { return nil }
        self.machineId = mid
        self.label = json["label"]?.text ?? mid
        self.platform = json["platform"]?.text ?? ""
        self.source = json["source"]?.text ?? "host"
        self.online = json["online"]?.bool ?? true
    }
}

public struct WorkbenchModelOption: Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var isDefault: Bool

    public init(id: String, name: String, isDefault: Bool = false) {
        self.id = id
        self.name = name
        self.isDefault = isDefault
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        self.id = id
        self.name = json["name"]?.text ?? id
        self.isDefault = json["isDefault"]?.bool ?? false
    }
}

public struct WorkbenchEngineInfo: Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var available: Bool
    public var executable: String?
    public var defaultModel: String?
    public var defaultEffort: String?
    public var models: [WorkbenchModelOption]

    public init(
        id: String,
        name: String,
        available: Bool,
        executable: String? = nil,
        defaultModel: String? = nil,
        defaultEffort: String? = nil,
        models: [WorkbenchModelOption] = []
    ) {
        self.id = id
        self.name = name
        self.available = available
        self.executable = executable
        self.defaultModel = defaultModel
        self.defaultEffort = defaultEffort
        self.models = models
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        self.id = id
        self.name = json["name"]?.text ?? id
        self.available = json["available"]?.bool ?? false
        self.executable = json["executable"]?.text
        self.defaultModel = json["defaultModel"]?.text
        self.defaultEffort = json["defaultEffort"]?.text
        self.models = (json["models"]?.array ?? []).compactMap(WorkbenchModelOption.init(json:))
    }
}

public struct WorkbenchProject: Sendable, Hashable, Identifiable {
    public var id: String
    public var name: String
    public var path: String
    public var isGitRepo: Bool
    public var branch: String?
    public var addedAt: Double

    public init(id: String, name: String, path: String, isGitRepo: Bool, branch: String? = nil, addedAt: Double = 0) {
        self.id = id
        self.name = name
        self.path = path
        self.isGitRepo = isGitRepo
        self.branch = branch
        self.addedAt = addedAt
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty,
              let path = json["path"]?.text else { return nil }
        self.id = id
        self.name = json["name"]?.text ?? path
        self.path = path
        self.isGitRepo = json["isGitRepo"]?.bool ?? false
        self.branch = json["branch"]?.text
        self.addedAt = json["addedAt"]?.double ?? 0
    }
}

public struct WorkbenchItem: Sendable, Hashable, Identifiable {
    public var id: String
    public var kind: String
    public var text: String
    public var title: String?
    public var status: String?
    public var command: String?
    public var exitCode: Int?
    public var approvalId: String?
    public var approvalDecision: String?
    public var createdAt: Double

    public init(
        id: String,
        kind: String,
        text: String,
        title: String? = nil,
        status: String? = nil,
        command: String? = nil,
        exitCode: Int? = nil,
        approvalId: String? = nil,
        approvalDecision: String? = nil,
        createdAt: Double = 0
    ) {
        self.id = id
        self.kind = kind
        self.text = text
        self.title = title
        self.status = status
        self.command = command
        self.exitCode = exitCode
        self.approvalId = approvalId
        self.approvalDecision = approvalDecision
        self.createdAt = createdAt
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        self.id = id
        self.kind = json["kind"]?.text ?? "system"
        self.text = json["text"]?.text ?? ""
        self.title = json["title"]?.text
        self.status = json["status"]?.text
        self.command = json["command"]?.text
        self.exitCode = json["exitCode"]?.int
        self.approvalId = json["approvalId"]?.text
        self.approvalDecision = json["approvalDecision"]?.text
        self.createdAt = json["createdAt"]?.double ?? 0
    }
}

public struct WorkbenchApprovalRequest: Sendable, Hashable, Identifiable {
    public var id: String
    public var threadId: String
    public var kind: String
    public var title: String
    public var detail: String
    public var command: String?
    public var filePath: String?
    public var cwd: String?
    public var createdAt: Double

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty,
              let threadId = json["threadId"]?.text else { return nil }
        self.id = id
        self.threadId = threadId
        self.kind = json["kind"]?.text ?? "command"
        self.title = json["title"]?.text ?? ""
        self.detail = json["detail"]?.text ?? ""
        self.command = json["command"]?.text
        self.filePath = json["filePath"]?.text
        self.cwd = json["cwd"]?.text
        self.createdAt = json["createdAt"]?.double ?? 0
    }
}

public struct WorkbenchThread: Sendable, Hashable, Identifiable {
    public var id: String
    public var projectId: String
    public var title: String
    public var cwd: String
    public var worktreePath: String?
    public var branch: String?
    public var engine: String
    public var model: String?
    public var effort: String?
    public var permissionMode: String
    public var externalSessionId: String?
    public var status: String
    public var items: [WorkbenchItem]
    public var pendingApprovals: [WorkbenchApprovalRequest]
    public var createdAt: Double
    public var updatedAt: Double

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty,
              let projectId = json["projectId"]?.text else { return nil }
        self.id = id
        self.projectId = projectId
        self.title = json["title"]?.text ?? id
        self.cwd = json["cwd"]?.text ?? ""
        self.worktreePath = json["worktreePath"]?.text
        self.branch = json["branch"]?.text
        self.engine = json["engine"]?.text ?? "codex"
        self.model = json["model"]?.text
        self.effort = json["effort"]?.text
        self.permissionMode = json["permissionMode"]?.text ?? "acceptEdits"
        self.externalSessionId = json["externalSessionId"]?.text
        self.status = json["status"]?.text ?? "idle"
        self.items = (json["items"]?.array ?? []).compactMap(WorkbenchItem.init(json:))
        self.pendingApprovals = (json["pendingApprovals"]?.array ?? []).compactMap(WorkbenchApprovalRequest.init(json:))
        self.createdAt = json["createdAt"]?.double ?? 0
        self.updatedAt = json["updatedAt"]?.double ?? 0
    }

    public mutating func applyPatch(json: JSONValue) {
        if let v = json["title"]?.text { title = v }
        if let v = json["status"]?.text { status = v }
        if let v = json["engine"]?.text { engine = v }
        if let v = json["model"]?.text { model = v.isEmpty ? nil : v }
        if let v = json["effort"]?.text { effort = v.isEmpty ? nil : v }
        if let v = json["permissionMode"]?.text { permissionMode = v }
        if let v = json["externalSessionId"]?.text { externalSessionId = v }
        if let arr = json["pendingApprovals"]?.array {
            pendingApprovals = arr.compactMap(WorkbenchApprovalRequest.init(json:))
        }
        if let v = json["updatedAt"]?.double { updatedAt = v }
    }
}

public struct WorkbenchDiffFile: Sendable, Hashable, Identifiable {
    public var id: String { path }
    public var path: String
    public var status: String
    public var additions: Int
    public var deletions: Int
    public var patch: String

    public init(path: String, status: String, additions: Int, deletions: Int, patch: String) {
        self.path = path
        self.status = status
        self.additions = additions
        self.deletions = deletions
        self.patch = patch
    }

    public init?(json: JSONValue) {
        guard let path = json["path"]?.text, !path.isEmpty else { return nil }
        self.path = path
        self.status = json["status"]?.text ?? "M"
        self.additions = json["additions"]?.int ?? 0
        self.deletions = json["deletions"]?.int ?? 0
        self.patch = json["patch"]?.text ?? ""
    }
}

public struct WorkbenchSnapshot: Sendable {
    public var machineId: String?
    public var engines: [WorkbenchEngineInfo]
    public var projects: [WorkbenchProject]
    public var threads: [WorkbenchThread]

    public init(
        machineId: String? = nil,
        engines: [WorkbenchEngineInfo] = [],
        projects: [WorkbenchProject] = [],
        threads: [WorkbenchThread] = []
    ) {
        self.machineId = machineId
        self.engines = engines
        self.projects = projects
        self.threads = threads
    }

    public init(json: JSONValue) {
        self.machineId = json["machineId"]?.text
        self.engines = (json["engines"]?.array ?? []).compactMap(WorkbenchEngineInfo.init(json:))
        self.projects = (json["projects"]?.array ?? []).compactMap(WorkbenchProject.init(json:))
        self.threads = (json["threads"]?.array ?? []).compactMap(WorkbenchThread.init(json:))
    }
}

public struct WorkbenchEvent: Sendable {
    public var type: String
    public var threadId: String
    public var threadPatch: JSONValue?
    public var item: WorkbenchItem?
    public var itemId: String?
    public var delta: String?
    public var approval: WorkbenchApprovalRequest?
    public var approvalId: String?
    public var decision: String?
    public var status: String?
    public var error: String?

    public init?(json: JSONValue) {
        guard let type = json["type"]?.text,
              let threadId = json["threadId"]?.text, !threadId.isEmpty else { return nil }
        self.type = type
        self.threadId = threadId
        self.threadPatch = json["thread"]
        self.item = json["item"].flatMap(WorkbenchItem.init(json:))
        self.itemId = json["itemId"]?.text
        self.delta = json["delta"]?.text
        self.approval = json["approval"].flatMap(WorkbenchApprovalRequest.init(json:))
        self.approvalId = json["approvalId"]?.text
        self.decision = json["decision"]?.text
        self.status = json["status"]?.text
        self.error = json["error"]?.text
    }
}

public struct WorkbenchBrowseEntry: Sendable, Hashable, Identifiable {
    public var id: String { path }
    public var name: String
    public var path: String
    public var isGitRepo: Bool

    public init?(json: JSONValue) {
        guard let name = json["name"]?.text,
              let path = json["path"]?.text else { return nil }
        self.name = name
        self.path = path
        self.isGitRepo = json["isGitRepo"]?.bool ?? false
    }
}

public struct WorkbenchBrowseResult: Sendable {
    public var path: String
    public var parent: String
    public var entries: [WorkbenchBrowseEntry]

    public init(json: JSONValue) {
        self.path = json["path"]?.text ?? ""
        self.parent = json["parent"]?.text ?? ""
        self.entries = (json["entries"]?.array ?? []).compactMap(WorkbenchBrowseEntry.init(json:))
    }
}

// MARK: - Free Model Presets DTOs (Round 16)

public struct FreeModelPreset: Sendable, Identifiable, Hashable {
    public var id: String
    public var name: String
    public var apiFormat: String
    public var baseUrl: String
    public var requiresKey: Bool
    public var models: [String]
    public var badge: String
    public var description: String
    public var descriptionZh: String
    public var docsUrl: String

    public init(
        id: String,
        name: String,
        apiFormat: String = "openai",
        baseUrl: String,
        requiresKey: Bool,
        models: [String],
        badge: String,
        description: String,
        descriptionZh: String,
        docsUrl: String = ""
    ) {
        self.id = id
        self.name = name
        self.apiFormat = apiFormat
        self.baseUrl = baseUrl
        self.requiresKey = requiresKey
        self.models = models
        self.badge = badge
        self.description = description
        self.descriptionZh = descriptionZh
        self.docsUrl = docsUrl
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty,
              let name = json["name"]?.text else { return nil }
        self.init(
            id: id,
            name: name,
            apiFormat: json["apiFormat"]?.text ?? "openai",
            baseUrl: json["baseUrl"]?.text ?? "",
            requiresKey: json["requiresKey"]?.bool ?? true,
            models: (json["models"]?.array ?? []).compactMap(\.text),
            badge: json["badge"]?.text ?? "",
            description: json["description"]?.text ?? "",
            descriptionZh: json["descriptionZh"]?.text ?? json["description"]?.text ?? "",
            docsUrl: json["docsUrl"]?.text ?? ""
        )
    }

    public var localizedDescription: String {
        L10n.isChinese ? (descriptionZh.isEmpty ? description : descriptionZh) : (description.isEmpty ? descriptionZh : description)
    }
}

public struct QuickConnectResponse: Sendable {
    public var ok: Bool
    public var presetId: String
    public var providerId: String
    public var profileId: String
    public var profileIds: [String]
    public var defaultRouteChanged: Bool
    public var configured: Bool
    public var config: JSONValue?

    public init(json: JSONValue) {
        self.ok = json["ok"]?.bool ?? true
        self.presetId = json["presetId"]?.text ?? ""
        self.providerId = json["providerId"]?.text ?? ""
        self.profileId = json["profileId"]?.text ?? ""
        self.profileIds = (json["profileIds"]?.array ?? []).compactMap(\.text)
        self.defaultRouteChanged = json["defaultRouteChanged"]?.bool ?? false
        self.configured = json["configured"]?.bool ?? true
        self.config = json["config"]
    }
}

// MARK: - Webhook Manager DTOs (Round 16)

public struct WebhookRecord: Sendable, Identifiable, Hashable {
    public var id: String
    public var agentId: String?
    public var automationId: String?
    public var name: String
    public var direction: String // "inbound" | "outbound" | "both"
    public var targetUrl: String
    public var events: [String]
    public var enabled: Bool
    public var inboundUrl: String
    public var lastDeliveryAtMs: Double?
    public var lastStatus: Int?
    public var createdAtMs: Double

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        self.id = id
        self.agentId = json["agentId"]?.text
        self.automationId = json["automationId"]?.text
        self.name = json["name"]?.text ?? id
        self.direction = json["direction"]?.text ?? "both"
        self.targetUrl = json["targetUrl"]?.string ?? ""
        self.events = (json["events"]?.array ?? []).compactMap(\.text)
        self.enabled = json["enabled"]?.bool ?? true
        self.inboundUrl = json["inboundUrl"]?.text ?? "/webhooks/trigger/\(id)"
        self.lastDeliveryAtMs = json["lastDeliveryAtMs"]?.double
        self.lastStatus = json["lastStatus"]?.int
        self.createdAtMs = json["createdAtMs"]?.double ?? 0
    }
}

public struct WebhookDeliveryLog: Sendable, Identifiable, Hashable {
    public var id: String
    public var webhookId: String
    public var statusCode: Int
    public var ok: Bool
    public var sourceIp: String?
    public var signatureValid: Bool?
    public var latencyMs: Int?
    public var error: String?
    public var payloadJson: String?
    public var receivedAtMs: Double

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        self.id = id
        self.webhookId = json["webhookId"]?.text ?? ""
        self.statusCode = json["statusCode"]?.int ?? 0
        self.ok = json["ok"]?.bool ?? false
        self.sourceIp = json["sourceIp"]?.text
        self.signatureValid = json["signatureValid"]?.bool
        self.latencyMs = json["latencyMs"]?.int
        self.error = json["error"]?.text
        self.payloadJson = json["payloadJson"]?.string
        self.receivedAtMs = json["receivedAtMs"]?.double ?? 0
    }
}

public struct WebhookCreateResult: Sendable {
    public var webhook: WebhookRecord
    public var secret: String?

    public init?(json: JSONValue) {
        guard let whJson = json["webhook"], let wh = WebhookRecord(json: whJson) else { return nil }
        self.webhook = wh
        self.secret = json["secret"]?.text
    }
}

// MARK: - Phase D Models (Bot Memory, Routine Run History, OAuth, Library Routing, Serialized Toggles)

public struct BotMemoryItem: Sendable, Identifiable, Equatable {
    public var id: String
    public var kind: String
    public var category: String
    public var status: String
    public var content: String
    public var confidence: Double
    public var pinned: Bool
    public var source: String
    public var evidenceCount: Int
    public var updatedAtMs: Double?

    public init(
        id: String = UUID().uuidString,
        kind: String = "note",
        category: String? = nil,
        status: String = "active",
        content: String,
        confidence: Double = 1.0,
        pinned: Bool = false,
        source: String = "manual",
        evidenceCount: Int = 1,
        updatedAtMs: Double? = nil
    ) {
        self.id = id
        self.kind = kind
        self.category = category ?? kind
        self.status = status
        self.content = content
        self.confidence = confidence
        self.pinned = pinned
        self.source = source
        self.evidenceCount = max(1, evidenceCount)
        self.updatedAtMs = updatedAtMs
    }

    public init?(json: JSONValue) {
        if let str = json.string {
            let trimmed = str.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return nil }
            self.init(id: trimmed, kind: "fact", category: "fact", content: trimmed, updatedAtMs: nil)
            return
        }
        guard let content = json["content"]?.string ?? json["text"]?.string ?? json["fact"]?.string else {
            return nil
        }
        let cat = json["category"]?.text ?? json["kind"]?.text ?? "fact"
        self.init(
            id: json["id"]?.text ?? UUID().uuidString,
            kind: json["kind"]?.text ?? cat,
            category: cat,
            status: json["status"]?.text ?? "active",
            content: content,
            confidence: json["confidence"]?.double ?? 1.0,
            pinned: json["pinned"]?.bool ?? false,
            source: json["source"]?.text ?? "manual",
            evidenceCount: json["evidenceCount"]?.int ?? 1,
            updatedAtMs: json["updatedAtMs"]?.double ?? json["updatedAt"]?.double
        )
    }

    public var jsonObject: JSONValue {
        var obj: [String: JSONValue] = [
            "id": .string(id),
            "kind": .string(kind),
            "category": .string(category),
            "status": .string(status),
            "content": .string(content),
            "confidence": .number(confidence),
            "pinned": .bool(pinned),
            "source": .string(source),
            "evidenceCount": .number(Double(evidenceCount)),
        ]
        if let updatedAtMs { obj["updatedAtMs"] = .number(updatedAtMs) }
        return .object(obj)
    }
}

public struct AgentMemoryPolicy: Sendable, Equatable {
    public var learnEnabled: Bool
    public var sharedMemoryAccess: String
    public var externalProviderEnabled: Bool

    public init(
        learnEnabled: Bool = false,
        sharedMemoryAccess: String = "read_write",
        externalProviderEnabled: Bool = true
    ) {
        self.learnEnabled = learnEnabled
        self.sharedMemoryAccess = sharedMemoryAccess
        self.externalProviderEnabled = externalProviderEnabled
    }

    public init(json: JSONValue) {
        self.learnEnabled = json["learnEnabled"]?.bool ?? false
        let rawAccess = json["sharedMemoryAccess"]?.text ?? "read_write"
        if rawAccess == "read_only" || rawAccess == "disabled" {
            self.sharedMemoryAccess = rawAccess
        } else {
            self.sharedMemoryAccess = "read_write"
        }
        self.externalProviderEnabled = json["externalProviderEnabled"]?.bool ?? true
    }
}

public struct BotMemoryDocument: Sendable, Equatable {
    public var content: String
    public var items: [BotMemoryItem]
    public var activeCount: Int
    public var archivedCount: Int
    public var budgetChars: Int?
    public var usedChars: Int?
    public var usagePct: Int?
    public var learnEnabled: Bool
    public var policy: AgentMemoryPolicy?
    public var lastExtractedAtMs: Double?
    public var lastDreamAtMs: Double?
    public var externalProviderKind: String?
    public var externalProviderLabel: String?
    public var updatedAtMs: Double?
    public var readOnly: Bool

    public init(
        content: String = "",
        items: [BotMemoryItem] = [],
        activeCount: Int? = nil,
        archivedCount: Int? = nil,
        budgetChars: Int? = nil,
        usedChars: Int? = nil,
        usagePct: Int? = nil,
        learnEnabled: Bool = false,
        policy: AgentMemoryPolicy? = nil,
        lastExtractedAtMs: Double? = nil,
        lastDreamAtMs: Double? = nil,
        externalProviderKind: String? = nil,
        externalProviderLabel: String? = nil,
        updatedAtMs: Double? = nil,
        readOnly: Bool = false
    ) {
        self.content = content
        self.items = items
        self.activeCount = activeCount ?? items.filter { $0.status == "active" }.count
        self.archivedCount = archivedCount ?? items.filter { $0.status == "archived" || $0.status == "superseded" }.count
        self.budgetChars = budgetChars
        self.usedChars = usedChars
        self.usagePct = usagePct
        self.learnEnabled = learnEnabled
        self.policy = policy
        self.lastExtractedAtMs = lastExtractedAtMs
        self.lastDreamAtMs = lastDreamAtMs
        self.externalProviderKind = externalProviderKind
        self.externalProviderLabel = externalProviderLabel
        self.updatedAtMs = updatedAtMs
        self.readOnly = readOnly
    }

    public init(json: JSONValue) {
        let items = (json["items"]?.array ?? json["memories"]?.array ?? json["entries"]?.array ?? [])
            .compactMap(BotMemoryItem.init(json:))
        let directContent = json["content"]?.string ?? json["markdown"]?.string ?? json["text"]?.string
        let resolvedContent = directContent ?? ""
        self.content = resolvedContent
        self.items = items
        self.activeCount = json["activeCount"]?.int ?? items.filter { $0.status == "active" }.count
        self.archivedCount = json["archivedCount"]?.int ?? items.filter { $0.status == "archived" || $0.status == "superseded" }.count
        self.budgetChars = json["budgetChars"]?.int
        self.usedChars = json["usedChars"]?.int
        self.usagePct = json["usagePct"]?.int
        let parsedPolicy = json["policy"].map(AgentMemoryPolicy.init(json:))
        self.policy = parsedPolicy
        self.learnEnabled = json["learnEnabled"]?.bool ?? parsedPolicy?.learnEnabled ?? json["settings"]?["enabled"]?.bool ?? false
        self.lastExtractedAtMs = json["lastExtractedAtMs"]?.double
        self.lastDreamAtMs = json["lastDreamAtMs"]?.double
        self.externalProviderKind = json["externalProviderKind"]?.text ?? json["settings"]?["externalProviderKind"]?.text
        self.externalProviderLabel = json["externalProviderLabel"]?.text ?? json["settings"]?["externalProviderLabel"]?.text
        self.updatedAtMs = json["updatedAtMs"]?.double ?? json["updatedAt"]?.double
        self.readOnly = json["readOnly"]?.bool ?? false
    }
}

public struct MemoryExtractResult: Sendable, Equatable {
    public var ok: Bool
    public var added: Int
    public var superseded: Int
    public var reinforced: Int
    public var archived: Int
    public var skippedReason: String?

    public init(json: JSONValue) {
        self.ok = json["ok"]?.bool ?? true
        self.added = json["added"]?.int ?? 0
        self.superseded = json["superseded"]?.int ?? 0
        self.reinforced = json["reinforced"]?.int ?? 0
        self.archived = json["archived"]?.int ?? 0
        self.skippedReason = json["skippedReason"]?.text
    }
}

public struct MemoryDreamResult: Sendable, Equatable {
    public var ok: Bool
    public var scannedAgents: Int
    public var merged: Int
    public var superseded: Int
    public var archived: Int
    public var skippedReason: String?

    public init(json: JSONValue) {
        self.ok = json["ok"]?.bool ?? true
        self.scannedAgents = json["scannedAgents"]?.int ?? 0
        self.merged = json["merged"]?.int ?? 0
        self.superseded = json["superseded"]?.int ?? 0
        self.archived = json["archived"]?.int ?? 0
        self.skippedReason = json["skippedReason"]?.text
    }
}

public struct RoutineRunRecord: Sendable, Identifiable, Equatable {
    public var id: String
    public var status: String
    public var startedAtMs: Double?
    public var finishedAtMs: Double?
    public var durationMs: Int?
    public var output: String
    public var error: String?
    public var triggerType: String?

    public init(
        id: String,
        status: String,
        startedAtMs: Double? = nil,
        finishedAtMs: Double? = nil,
        durationMs: Int? = nil,
        output: String = "",
        error: String? = nil,
        triggerType: String? = nil
    ) {
        self.id = id
        self.status = status
        self.startedAtMs = startedAtMs
        self.finishedAtMs = finishedAtMs
        self.durationMs = durationMs
        self.output = output
        self.error = error
        self.triggerType = triggerType
    }

    public init?(json: JSONValue) {
        let rawId = json["id"]?.text ?? json["runId"]?.text ?? json["executionId"]?.text
        let started = json["startedAtMs"]?.double ?? json["startedAt"]?.double ?? json["createdAtMs"]?.double
        let finished = json["finishedAtMs"]?.double ?? json["finishedAt"]?.double ?? json["completedAtMs"]?.double
        let id = rawId ?? (started.map { "run-\(Int($0))" } ?? UUID().uuidString)
        let status = (json["status"]?.text ?? json["outcome"]?.text ?? (json["ok"]?.bool == false ? "failed" : "completed")).lowercased()
        let explicitDur = json["durationMs"]?.int ?? json["duration"]?.int
        let derivedDur: Int? = {
            if let explicitDur { return max(0, explicitDur) }
            if let started, let finished, finished >= started { return Int(finished - started) }
            return nil
        }()
        let output = json["output"]?.string
            ?? json["summary"]?.string
            ?? json["result"]?.string
            ?? json["message"]?.string
            ?? ""
        self.init(
            id: id,
            status: status,
            startedAtMs: started,
            finishedAtMs: finished,
            durationMs: derivedDur,
            output: output,
            error: json["error"]?.text,
            triggerType: json["triggerType"]?.text
        )
    }

    public var isSuccess: Bool {
        ["ok", "success", "succeeded", "completed", "done"].contains(status.lowercased())
    }

    public var isFailure: Bool {
        ["error", "failed", "failure", "timeout", "cancelled", "rejected"].contains(status.lowercased())
    }

    public var isRunning: Bool {
        ["running", "pending", "queued", "started"].contains(status.lowercased())
    }

    public var formattedDuration: String {
        guard let durationMs else { return "—" }
        if durationMs < 1_000 { return "\(durationMs) ms" }
        let secs = Double(durationMs) / 1_000.0
        if secs < 60 { return String(format: "%.1fs", secs) }
        let mins = Int(secs) / 60
        let rem = Int(secs) % 60
        return "\(mins)m \(rem)s"
    }
}

public struct ConnectorOAuthStartResponse: Sendable, Equatable {
    public var authorizationUrl: String?
    public var stateId: String?
    public var redirectUri: String?
    public var requiresManualConfig: Bool
    public var message: String?

    public init(
        authorizationUrl: String? = nil,
        stateId: String? = nil,
        redirectUri: String? = nil,
        requiresManualConfig: Bool = false,
        message: String? = nil
    ) {
        self.authorizationUrl = authorizationUrl
        self.stateId = stateId
        self.redirectUri = redirectUri
        self.requiresManualConfig = requiresManualConfig
        self.message = message
    }

    public init(json: JSONValue) {
        let url = json["authorizationUrl"]?.text ?? json["authUrl"]?.text ?? json["url"]?.text
        let state = json["stateId"]?.text ?? json["state"]?.text
        let redirect = json["redirectUri"]?.text
        let manual = json["requiresManualConfig"]?.bool ?? (url == nil || url?.isEmpty == true)
        let msg = json["message"]?.text ?? json["error"]?.text
        self.init(
            authorizationUrl: url,
            stateId: state,
            redirectUri: redirect,
            requiresManualConfig: manual,
            message: msg
        )
    }
}

public struct OAuthCallbackResult: Sendable, Equatable {
    public var code: String?
    public var state: String?
    public var status: String?
    public var error: String?
    public var errorDescription: String?
    public var isSuccess: Bool
    public var isCancelled: Bool

    public init(
        code: String? = nil,
        state: String? = nil,
        status: String? = nil,
        error: String? = nil,
        errorDescription: String? = nil,
        isSuccess: Bool = false,
        isCancelled: Bool = false
    ) {
        self.code = code
        self.state = state
        self.status = status
        self.error = error
        self.errorDescription = errorDescription
        self.isSuccess = isSuccess
        self.isCancelled = isCancelled
    }
}

public enum RokBotOAuthCallbackParser {
    public static let callbackScheme = "rokbot"

    public static func parse(_ url: URL) -> OAuthCallbackResult {
        guard let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return OAuthCallbackResult(error: "invalid_url", isSuccess: false)
        }
        let items = components.queryItems ?? []
        func val(_ name: String) -> String? {
            items.first(where: { $0.name.lowercased() == name.lowercased() })?.value?
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .nilIfEmpty
        }

        let code = val("code") ?? val("authorizationCode")
        let state = val("state") ?? val("stateId")
        let status = val("status")?.lowercased() ?? val("authorization")?.lowercased()
        let error = val("error")
        let errorDesc = val("error_description") ?? val("errorDescription") ?? val("message")
        let cancelled = error?.lowercased() == "access_denied" || error?.lowercased() == "cancelled"

        if let error, !error.isEmpty {
            return OAuthCallbackResult(
                code: code,
                state: state,
                status: status ?? "error",
                error: error,
                errorDescription: errorDesc,
                isSuccess: false,
                isCancelled: cancelled
            )
        }
        if status == "error" || status == "failed" {
            return OAuthCallbackResult(
                code: code,
                state: state,
                status: status,
                error: "oauth_failed",
                errorDescription: errorDesc,
                isSuccess: false,
                isCancelled: false
            )
        }
        let ok = (code != nil && !(code?.isEmpty ?? true)) || status == "success" || status == "ok"
        return OAuthCallbackResult(
            code: code,
            state: state,
            status: status ?? (ok ? "success" : nil),
            error: ok ? nil : "missing_code",
            errorDescription: errorDesc,
            isSuccess: ok,
            isCancelled: false
        )
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}

public enum LibraryPreviewKind: String, Sendable, Equatable {
    case image
    case video
    case audio
    case document
}

public enum LibraryFileRouter {
    private static let imageExtensions: Set<String> = [
        "png", "jpg", "jpeg", "webp", "gif", "heic", "heif", "bmp", "tiff", "tif", "svg",
    ]
    private static let videoExtensions: Set<String> = [
        "mp4", "mov", "m4v", "webm", "avi", "mkv", "3gp",
    ]
    private static let audioExtensions: Set<String> = [
        "mp3", "m4a", "wav", "ogg", "aac", "flac", "opus", "caf",
    ]

    public static func previewKind(fileName: String, contentType: String? = nil) -> LibraryPreviewKind {
        let mime = (contentType ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if mime.hasPrefix("image/") { return .image }
        if mime.hasPrefix("video/") { return .video }
        if mime.hasPrefix("audio/") { return .audio }

        let ext = ((fileName as NSString).pathExtension).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if imageExtensions.contains(ext) { return .image }
        if videoExtensions.contains(ext) { return .video }
        if audioExtensions.contains(ext) { return .audio }
        return .document
    }

    public static func mimeType(for fileName: String, fallback: String = "application/octet-stream") -> String {
        let ext = ((fileName as NSString).pathExtension).trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch ext {
        case "png": return "image/png"
        case "jpg", "jpeg": return "image/jpeg"
        case "webp": return "image/webp"
        case "gif": return "image/gif"
        case "heic": return "image/heic"
        case "heif": return "image/heif"
        case "svg": return "image/svg+xml"
        case "mp4": return "video/mp4"
        case "mov": return "video/quicktime"
        case "m4v": return "video/x-m4v"
        case "mp3": return "audio/mpeg"
        case "m4a": return "audio/mp4"
        case "wav": return "audio/wav"
        case "ogg": return "audio/ogg"
        case "aac": return "audio/aac"
        case "flac": return "audio/flac"
        case "pdf": return "application/pdf"
        case "txt", "log": return "text/plain"
        case "md", "markdown": return "text/markdown"
        case "json": return "application/json"
        case "csv": return "text/csv"
        case "html", "htm": return "text/html"
        case "docx": return "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        case "xlsx": return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        case "pptx": return "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        default: return fallback
        }
    }
}

/// Serializes toggle writes per routine ID so rapid double-taps execute strictly in FIFO order
/// without interleaved network races.
@MainActor
public final class RoutineToggleQueue {
    private var tails: [String: Task<Void, Never>] = [:]
    public private(set) var inFlightCounts: [String: Int] = [:]

    public init() {}

    public func isInFlight(_ id: String) -> Bool {
        (inFlightCounts[id] ?? 0) > 0
    }

    @discardableResult
    public func enqueue(
        id: String,
        operation: @escaping @MainActor @Sendable () async -> Void
    ) -> Task<Void, Never> {
        let previous = tails[id]
        inFlightCounts[id, default: 0] += 1
        let task = Task { @MainActor [weak self] in
            await previous?.value
            await operation()
            if let self {
                let remaining = max(0, (self.inFlightCounts[id] ?? 1) - 1)
                if remaining == 0 {
                    self.inFlightCounts.removeValue(forKey: id)
                } else {
                    self.inFlightCounts[id] = remaining
                }
            }
        }
        tails[id] = task
        return task
    }
}

public struct CanvasItem: Sendable, Hashable, Identifiable, Codable {
    public var id: String
    public var agentId: String
    public var title: String
    public var html: String
    public var visibility: String
    public var appUrl: String?
    public var publicUrl: String?
    public var updatedAtMs: Double

    public init(
        id: String,
        agentId: String = "",
        title: String = "Canvas",
        html: String = "",
        visibility: String = "private",
        appUrl: String? = nil,
        publicUrl: String? = nil,
        updatedAtMs: Double = 0
    ) {
        self.id = id
        self.agentId = agentId
        self.title = title
        self.html = html
        self.visibility = visibility
        self.appUrl = appUrl
        self.publicUrl = publicUrl
        self.updatedAtMs = updatedAtMs
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        self.init(
            id: id,
            agentId: json["agentId"]?.text ?? json["agent_id"]?.text ?? "",
            title: json["title"]?.text ?? "Canvas",
            html: json["html"]?.string ?? "",
            visibility: json["visibility"]?.text ?? "private",
            appUrl: json["appUrl"]?.text,
            publicUrl: json["publicUrl"]?.text,
            updatedAtMs: json["updatedAtMs"]?.double ?? json["updated_at_ms"]?.double ?? 0
        )
    }
}

// MARK: - Model Routing & Summary (R1/R2 Parity)

public struct ModelRouteFallback: Sendable, Hashable, Codable {
    public var profileId: String
    public var effort: String?

    public init(profileId: String, effort: String? = nil) {
        self.profileId = profileId
        self.effort = effort
    }

    public init?(json: JSONValue) {
        guard let profileId = json["profileId"]?.text, !profileId.isEmpty else { return nil }
        self.init(profileId: profileId, effort: json["effort"]?.text)
    }
}

public struct ModelRoute: Sendable, Hashable, Codable {
    public var profileId: String
    public var effort: String
    public var fallbacks: [ModelRouteFallback]

    public init(
        profileId: String,
        effort: String = "default",
        fallbacks: [ModelRouteFallback] = []
    ) {
        self.profileId = profileId
        self.effort = effort.isEmpty ? "default" : effort
        self.fallbacks = fallbacks
    }

    public init?(json: JSONValue) {
        guard let profileId = json["profileId"]?.text, !profileId.isEmpty else { return nil }
        let effort = json["effort"]?.text ?? "default"
        let fallbacks = (json["fallbacks"]?.array ?? []).compactMap(ModelRouteFallback.init(json:))
        self.init(profileId: profileId, effort: effort, fallbacks: fallbacks)
    }
}

public struct ModelSummaryProfile: Sendable, Hashable, Identifiable, Codable {
    public var id: String
    public var name: String
    public var providerId: String
    public var providerName: String
    public var model: String
    public var authType: String
    public var efforts: [String]
    public var contextWindowTokens: Int?
    public var summaryThresholdTokens: Int?
    public var accountLabel: String?
    public var oauthStatus: String?
    public var oauthExpiresAtMs: Double?

    public init(
        id: String,
        name: String,
        providerId: String,
        providerName: String,
        model: String,
        authType: String = "none",
        efforts: [String] = [],
        contextWindowTokens: Int? = nil,
        summaryThresholdTokens: Int? = nil,
        accountLabel: String? = nil,
        oauthStatus: String? = nil,
        oauthExpiresAtMs: Double? = nil
    ) {
        self.id = id
        self.name = name
        self.providerId = providerId
        self.providerName = providerName
        self.model = model
        self.authType = authType
        self.efforts = efforts
        self.contextWindowTokens = contextWindowTokens
        self.summaryThresholdTokens = summaryThresholdTokens
        self.accountLabel = accountLabel
        self.oauthStatus = oauthStatus
        self.oauthExpiresAtMs = oauthExpiresAtMs
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        let providerId = json["providerId"]?.text ?? "custom"
        let providerName = json["providerName"]?.text ?? providerId
        let model = json["model"]?.text ?? id
        let name = json["name"]?.text ?? model
        let authType = json["authType"]?.text ?? "none"
        let efforts = (json["efforts"]?.array ?? []).compactMap(\.text)
        self.init(
            id: id,
            name: name,
            providerId: providerId,
            providerName: providerName,
            model: model,
            authType: authType,
            efforts: efforts,
            contextWindowTokens: json["contextWindowTokens"]?.int,
            summaryThresholdTokens: json["summaryThresholdTokens"]?.int,
            accountLabel: json["accountLabel"]?.text,
            oauthStatus: json["oauthStatus"]?.text,
            oauthExpiresAtMs: json["oauthExpiresAtMs"]?.double
        )
    }

    public var isOAuth: Bool {
        authType.lowercased() == "oauth"
    }

    public var isOAuthExpiredOrError: Bool {
        guard isOAuth else { return false }
        let st = oauthStatus?.lowercased()
        if st == "expired" || st == "error" {
            return true
        }
        if let exp = oauthExpiresAtMs, exp > 0, exp <= Date().timeIntervalSince1970 * 1000 {
            return true
        }
        return false
    }

    public var authBadgeLabel: String {
        switch authType.lowercased() {
        case "oauth": return "OAuth"
        case "api-key": return "API"
        case "none": return "Local"
        default: return authType
        }
    }

    public var oauthDisplayBadge: String {
        if isOAuth, let label = accountLabel?.trimmingCharacters(in: .whitespacesAndNewlines), !label.isEmpty {
            return "OAuth · \(label)"
        }
        return authBadgeLabel
    }

    public var supportedEfforts: [String] {
        var result = ["default"]
        for item in efforts where !item.isEmpty && !result.contains(item) {
            result.append(item)
        }
        return result
    }

    public static func effortLabel(_ effort: String) -> String {
        switch effort.lowercased() {
        case "default", "": return L10n.t("默认", "Default")
        case "auto": return L10n.t("自动", "Auto")
        case "none": return L10n.t("关闭", "Off")
        case "minimal": return L10n.t("极简", "Minimal")
        case "low": return L10n.t("低", "Low")
        case "medium": return L10n.t("中", "Med")
        case "high": return L10n.t("高", "High")
        case "xhigh": return "xHigh"
        case "max": return "Max"
        case "ultra": return L10n.t("超高", "Ultra")
        case "persistent": return L10n.t("持久", "Persistent")
        default: return effort.capitalized
        }
    }
}

public struct ModelProfileGroup: Sendable, Hashable, Identifiable {
    public var id: String { providerId }
    public var providerId: String
    public var providerName: String
    public var profiles: [ModelSummaryProfile]

    public init(providerId: String, providerName: String, profiles: [ModelSummaryProfile]) {
        self.providerId = providerId
        self.providerName = providerName
        self.profiles = profiles
    }
}

public struct ModelSummaryResponse: Sendable, Hashable, Codable {
    public var ok: Bool
    public var revision: String
    public var defaultRoute: ModelRoute?
    public var botRoutes: [String: ModelRoute]
    public var voiceCallRoute: ModelRoute?
    public var botVoiceRoutes: [String: ModelRoute]
    public var profiles: [ModelSummaryProfile]
    public var canEditDefaultRoute: Bool

    public init(
        ok: Bool = true,
        revision: String = "",
        defaultRoute: ModelRoute? = nil,
        botRoutes: [String: ModelRoute] = [:],
        voiceCallRoute: ModelRoute? = nil,
        botVoiceRoutes: [String: ModelRoute] = [:],
        profiles: [ModelSummaryProfile] = [],
        canEditDefaultRoute: Bool = false
    ) {
        self.ok = ok
        self.revision = revision
        self.defaultRoute = defaultRoute
        self.botRoutes = botRoutes
        self.voiceCallRoute = voiceCallRoute
        self.botVoiceRoutes = botVoiceRoutes
        self.profiles = profiles
        self.canEditDefaultRoute = canEditDefaultRoute
    }

    public init(json: JSONValue) {
        let hasProtocolFields = json["ok"] != nil
            || json["profiles"] != nil
            || json["canEditDefaultRoute"] != nil
            || json["defaultRoute"] != nil
        let ok = json["ok"]?.bool ?? hasProtocolFields
        let revision = json["revision"]?.text ?? ""
        let defaultRoute = json["defaultRoute"].flatMap(ModelRoute.init(json:))
        var botRoutes: [String: ModelRoute] = [:]
        if let rawRoutes = json["botRoutes"]?.object {
            for (agentId, val) in rawRoutes {
                if let route = ModelRoute(json: val) {
                    botRoutes[agentId] = route
                }
            }
        }
        let voiceCallRoute = json["voiceCallRoute"].flatMap { $0 == .null ? nil : ModelRoute(json: $0) }
        var botVoiceRoutes: [String: ModelRoute] = [:]
        if let rawVoiceRoutes = json["botVoiceRoutes"]?.object {
            for (agentId, val) in rawVoiceRoutes {
                if let route = ModelRoute(json: val) {
                    botVoiceRoutes[agentId] = route
                }
            }
        }
        let profiles = (json["profiles"]?.array ?? []).compactMap(ModelSummaryProfile.init(json:))
        let canEdit = json["canEditDefaultRoute"]?.bool ?? false
        self.init(
            ok: ok,
            revision: revision,
            defaultRoute: defaultRoute,
            botRoutes: botRoutes,
            voiceCallRoute: voiceCallRoute,
            botVoiceRoutes: botVoiceRoutes,
            profiles: profiles,
            canEditDefaultRoute: canEdit
        )
    }

    public func effectiveRoute(forAgent agentId: String) -> (route: ModelRoute?, isCustom: Bool) {
        if let custom = botRoutes[agentId] {
            return (custom, true)
        }
        return (defaultRoute, false)
    }

    public func profile(for profileId: String?) -> ModelSummaryProfile? {
        guard let profileId, !profileId.isEmpty else { return nil }
        return profiles.first(where: { $0.id == profileId })
    }

    public func groupedProfiles(matching query: String = "") -> [ModelProfileGroup] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let filtered = needle.isEmpty ? profiles : profiles.filter { profile in
            profile.name.lowercased().contains(needle)
                || profile.model.lowercased().contains(needle)
                || profile.providerName.lowercased().contains(needle)
                || profile.providerId.lowercased().contains(needle)
                || profile.authBadgeLabel.lowercased().contains(needle)
        }
        var order: [String] = []
        var grouped: [String: (name: String, items: [ModelSummaryProfile])] = [:]
        for profile in filtered {
            if grouped[profile.providerId] == nil {
                order.append(profile.providerId)
                grouped[profile.providerId] = (profile.providerName, [profile])
            } else {
                grouped[profile.providerId]?.items.append(profile)
            }
        }
        return order.compactMap { pid in
            guard let entry = grouped[pid] else { return nil }
            return ModelProfileGroup(providerId: pid, providerName: entry.name, profiles: entry.items)
        }
    }
}

public struct SetBotModelRouteResult: Sendable, Hashable, Codable {
    public var ok: Bool
    public var agentId: String
    public var applied: String
    public var wasBusy: Bool
    public var route: ModelRoute?
    public var revision: String

    public init(
        ok: Bool = true,
        agentId: String,
        applied: String = "immediate",
        wasBusy: Bool = false,
        route: ModelRoute? = nil,
        revision: String = ""
    ) {
        self.ok = ok
        self.agentId = agentId
        self.applied = applied
        self.wasBusy = wasBusy
        self.route = route
        self.revision = revision
    }

    public var isNextTurn: Bool {
        applied == "next_turn" || wasBusy
    }

    public init(json: JSONValue, fallbackAgentId: String = "") {
        self.init(
            ok: json["ok"]?.bool ?? true,
            agentId: json["agentId"]?.text ?? fallbackAgentId,
            applied: json["applied"]?.text ?? ((json["wasBusy"]?.bool ?? false) ? "next_turn" : "immediate"),
            wasBusy: json["wasBusy"]?.bool ?? false,
            route: json["route"].flatMap(ModelRoute.init(json:)),
            revision: json["revision"]?.text ?? ""
        )
    }
}

public struct SetBotVoiceModelRouteResult: Sendable, Hashable, Codable {
    public var ok: Bool
    public var agentId: String
    public var route: ModelRoute?
    public var revision: String

    public init(
        ok: Bool = true,
        agentId: String,
        route: ModelRoute? = nil,
        revision: String = ""
    ) {
        self.ok = ok
        self.agentId = agentId
        self.route = route
        self.revision = revision
    }

    public init(json: JSONValue, fallbackAgentId: String = "") {
        self.init(
            ok: json["ok"]?.bool ?? true,
            agentId: json["agentId"]?.text ?? fallbackAgentId,
            route: json["route"].flatMap { $0 == .null ? nil : ModelRoute(json: $0) },
            revision: json["revision"]?.text ?? ""
        )
    }
}

public struct SetDefaultModelRouteResult: Sendable, Hashable, Codable {
    public var ok: Bool
    public var defaultRoute: ModelRoute?
    public var revision: String

    public init(ok: Bool = true, defaultRoute: ModelRoute? = nil, revision: String = "") {
        self.ok = ok
        self.defaultRoute = defaultRoute
        self.revision = revision
    }

    public init(json: JSONValue) {
        self.init(
            ok: json["ok"]?.bool ?? true,
            defaultRoute: json["defaultRoute"].flatMap(ModelRoute.init(json:)),
            revision: json["revision"]?.text ?? ""
        )
    }
}

// MARK: - Activity Inbox & Voice Call Nudge (Track D2 / D3)

public struct ActivityInboxItem: Sendable, Hashable, Identifiable, Codable {
    public var id: String
    public var userId: String
    public var agentId: String?
    public var kind: String
    public var title: String
    public var body: String
    public var status: String
    public var payload: [String: JSONValue]
    public var readAtMs: Double?
    public var resolvedAtMs: Double?
    public var createdAtMs: Double
    public var updatedAtMs: Double

    public init(
        id: String,
        userId: String = "",
        agentId: String? = nil,
        kind: String = "activity",
        title: String,
        body: String = "",
        status: String = "unread",
        payload: [String: JSONValue] = [:],
        readAtMs: Double? = nil,
        resolvedAtMs: Double? = nil,
        createdAtMs: Double = 0,
        updatedAtMs: Double = 0
    ) {
        self.id = id
        self.userId = userId
        self.agentId = agentId
        self.kind = kind
        self.title = title
        self.body = body
        self.status = status
        self.payload = payload
        self.readAtMs = readAtMs
        self.resolvedAtMs = resolvedAtMs
        self.createdAtMs = createdAtMs
        self.updatedAtMs = updatedAtMs
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty else { return nil }
        let title = json["title"]?.text ?? json["kind"]?.text ?? "Activity"
        let payloadObj = json["payload"]?.object ?? [:]
        self.init(
            id: id,
            userId: json["userId"]?.text ?? json["user_id"]?.text ?? "",
            agentId: json["agentId"]?.text ?? json["agent_id"]?.text,
            kind: json["kind"]?.text ?? "activity",
            title: title,
            body: json["body"]?.string ?? "",
            status: json["status"]?.text ?? "unread",
            payload: payloadObj,
            readAtMs: json["readAtMs"]?.double ?? json["read_at_ms"]?.double,
            resolvedAtMs: json["resolvedAtMs"]?.double ?? json["resolved_at_ms"]?.double,
            createdAtMs: json["createdAtMs"]?.double ?? json["created_at_ms"]?.double ?? 0,
            updatedAtMs: json["updatedAtMs"]?.double ?? json["updated_at_ms"]?.double ?? 0
        )
    }

    public var isUnread: Bool {
        status.lowercased() == "unread"
    }

    public var isResolved: Bool {
        status.lowercased() == "resolved"
    }

    public var automationId: String? {
        payload["automationId"]?.text ?? payload["routineId"]?.text
    }

    public var resolution: String? {
        payload["resolution"]?.text
    }

    public var canRerun: Bool {
        guard let aid = automationId, !aid.isEmpty else { return false }
        return true
    }
}

public struct VoiceCallNudge: Sendable, Hashable, Identifiable, Codable {
    public var id: String
    public var agentId: String
    public var callId: String?
    public var reason: String?
    public var label: String?
    public var createdAtMs: Double

    public init(
        id: String = UUID().uuidString,
        agentId: String,
        callId: String? = nil,
        reason: String? = nil,
        label: String? = nil,
        createdAtMs: Double = Date().timeIntervalSince1970 * 1000
    ) {
        self.id = id
        self.agentId = agentId
        self.callId = callId
        self.reason = reason
        self.label = label
        self.createdAtMs = createdAtMs
    }

    public init?(json: JSONValue) {
        guard let agentId = json["agentId"]?.text, !agentId.isEmpty else { return nil }
        let callId = json["callId"]?.text
        let reason = json["reason"]?.text
        let label = json["label"]?.text
        let id = callId ?? "\(agentId)-\(reason ?? "nudge")"
        self.init(
            id: id,
            agentId: agentId,
            callId: callId,
            reason: reason,
            label: label
        )
    }
}

public struct IncomingVoiceCall: Sendable, Hashable, Identifiable, Codable {
    public var id: String { callId }
    public var callId: String
    public var agentId: String
    public var agentName: String?
    public var agentTitle: String?
    public var avatarColor: String?
    public var avatarShape: String?
    public var avatarStyle: String?
    public var avatarUrl: String?
    public var reason: String?
    public var openingLine: String?
    public var urgent: Bool
    public var createdAtMs: Double
    public var expiresAtMs: Double

    public init(
        callId: String,
        agentId: String,
        agentName: String? = nil,
        agentTitle: String? = nil,
        avatarColor: String? = nil,
        avatarShape: String? = nil,
        avatarStyle: String? = nil,
        avatarUrl: String? = nil,
        reason: String? = nil,
        openingLine: String? = nil,
        urgent: Bool = false,
        createdAtMs: Double = Date().timeIntervalSince1970 * 1000,
        expiresAtMs: Double = (Date().timeIntervalSince1970 + 45) * 1000
    ) {
        self.callId = callId
        self.agentId = agentId
        self.agentName = agentName
        self.agentTitle = agentTitle
        self.avatarColor = avatarColor
        self.avatarShape = avatarShape
        self.avatarStyle = avatarStyle
        self.avatarUrl = avatarUrl
        self.reason = reason
        self.openingLine = openingLine
        self.urgent = urgent
        self.createdAtMs = createdAtMs
        self.expiresAtMs = expiresAtMs
    }

    public init?(json: JSONValue) {
        guard let callId = json["callId"]?.text, !callId.isEmpty,
              let agentId = json["agentId"]?.text, !agentId.isEmpty else { return nil }
        let nowMs = Date().timeIntervalSince1970 * 1000
        self.init(
            callId: callId,
            agentId: agentId,
            agentName: json["agentName"]?.text,
            agentTitle: json["agentTitle"]?.text,
            avatarColor: json["avatarColor"]?.text,
            avatarShape: json["avatarShape"]?.text,
            avatarStyle: json["avatarStyle"]?.text,
            avatarUrl: json["avatarUrl"]?.text,
            reason: json["reason"]?.text,
            openingLine: json["openingLine"]?.text,
            urgent: json["urgent"]?.bool ?? false,
            createdAtMs: json["createdAtMs"]?.double ?? nowMs,
            expiresAtMs: json["expiresAtMs"]?.double ?? (nowMs + 45_000)
        )
    }
}
// MARK: - Encrypted Vault Secrets (/local/secrets*)

public enum VaultSecretScope: String, Sendable, Hashable, Codable, CaseIterable {
    case global
    case agent
}

public struct VaultSecretItem: Sendable, Hashable, Codable, Identifiable {
    public var id: String
    public var name: String
    public var scope: VaultSecretScope
    public var agentId: String?
    public var envVarName: String?
    public var description: String
    public var hasValue: Bool
    public var maskedPreview: String?
    public var createdAtMs: Double
    public var updatedAtMs: Double

    public init(
        id: String,
        name: String,
        scope: VaultSecretScope = .global,
        agentId: String? = nil,
        envVarName: String? = nil,
        description: String = "",
        hasValue: Bool = true,
        maskedPreview: String? = nil,
        createdAtMs: Double = 0,
        updatedAtMs: Double = 0
    ) {
        self.id = id
        self.name = name
        self.scope = scope
        self.agentId = agentId
        self.envVarName = envVarName
        self.description = description
        self.hasValue = hasValue
        self.maskedPreview = maskedPreview
        self.createdAtMs = createdAtMs
        self.updatedAtMs = updatedAtMs
    }

    public init?(json: JSONValue) {
        guard let id = json["id"]?.text, !id.isEmpty,
              let name = json["name"]?.text, !name.isEmpty else { return nil }
        let scope: VaultSecretScope = json["scope"]?.text == "agent" ? .agent : .global
        self.init(
            id: id,
            name: name,
            scope: scope,
            agentId: json["agentId"]?.text,
            envVarName: json["envVarName"]?.text,
            description: json["description"]?.string ?? "",
            hasValue: json["hasValue"]?.bool ?? true,
            maskedPreview: json["maskedPreview"]?.text,
            createdAtMs: json["createdAtMs"]?.double ?? 0,
            updatedAtMs: json["updatedAtMs"]?.double ?? 0
        )
    }
}

public struct VaultSecretRevealResult: Sendable, Hashable {
    public var secret: VaultSecretItem?
    public var value: String

    public init(secret: VaultSecretItem? = nil, value: String) {
        self.secret = secret
        self.value = value
    }
}
