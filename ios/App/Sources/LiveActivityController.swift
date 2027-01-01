#if canImport(ActivityKit) && os(iOS)
import ActivityKit
import Foundation
import RokBotCore
import RokBotLiveActivityKit
import SwiftUI
import UIKit

@MainActor
@Observable
final class LiveActivityController {
    static let shared = LiveActivityController()

    private enum DefaultsKey {
        static let enabled = "rokbot_live_activities_enabled"
    }

    private(set) var isEnabled: Bool
    private(set) var systemActivitiesEnabled: Bool = ActivityAuthorizationInfo().areActivitiesEnabled
    private(set) var activeActivityCount: Int = 0
    private(set) var lastStatusMessage: String = ""
    private var knownActivityIds: Set<String> = []
    #if DEBUG
    private var debugPreviewIds: Set<String> = []
    #endif
    private var runStartMsByAgent: [String: Int64] = [:]
    private var lastUserTaskHints: [String: String] = [:]
    private var pendingStartTasks: [String: Task<Void, Never>] = [:]
    private let operationCoordinator = LiveActivityOperationCoordinator()
    private var darwinObserverRegistered = false
    private weak var boundSession: AppSessionViewModel?
    private var lastCallSignature: String = ""
    private var activeCallActivityId: String?

    func recordUserTaskHint(agentId: String, rawUserText: String) {
        guard !agentId.isEmpty else { return }
        if let hint = TaskDescriptionFormatter.summarizeUserPromptForTask(rawUserText, maxLen: 44) {
            lastUserTaskHints[agentId] = hint
        }
    }

    private init() {
        if UserDefaults.standard.object(forKey: DefaultsKey.enabled) != nil {
            self.isEnabled = UserDefaults.standard.bool(forKey: DefaultsKey.enabled)
        } else {
            self.isEnabled = true
        }
        registerDarwinObserverIfNeeded()
        refreshState()
    }

    var systemAllowsLiveActivities: Bool {
        ActivityAuthorizationInfo().areActivitiesEnabled
    }

    func refreshState() {
        systemActivitiesEnabled = ActivityAuthorizationInfo().areActivitiesEnabled
        activeActivityCount = Activity<RokBotActivityAttributes>.activities.count
    }

    #if DEBUG
    private func appendDebugLog(_ message: String) {
        guard let cachesDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else { return }
        let logURL = cachesDir.appendingPathComponent("live-activity-debug.log")
        let line = "[\(ISO8601DateFormatter().string(from: Date()))] \(message)\n"
        guard let data = line.data(using: .utf8) else { return }
        if FileManager.default.fileExists(atPath: logURL.path) {
            if let handle = try? FileHandle(forWritingTo: logURL) {
                defer { try? handle.close() }
                try? handle.seekToEnd()
                try? handle.write(contentsOf: data)
            }
        } else {
            try? data.write(to: logURL, options: .atomic)
        }
    }
    #endif

    func setEnabled(_ enabled: Bool) {
        isEnabled = enabled
        UserDefaults.standard.set(enabled, forKey: DefaultsKey.enabled)
        refreshState()
        if !enabled {
            Task { await endAllActivities(immediate: true) }
        }
    }

    func bind(session: AppSessionViewModel) {
        boundSession = session
        reconcileExistingActivities()
        refreshState()
    }

    func handlePendingIntentActionIfAny() {
        guard let session = boundSession else { return }
        while let action = RokBotLiveActivityActionStore.consume() {
            switch action.kind {
            case .toggleMute:
                if session.voiceCall.isCallActive {
                    session.voiceCall.toggleMute()
                    syncVoiceCall(session: session)
                }
            case .endCall:
                if session.voiceCall.isCallActive || session.isVoiceCallPresented {
                    session.endVoiceCall(ending: "hung-up", showFeedbackIfTurns: false)
                    syncVoiceCall(session: session)
                }
            case .rejectApproval:
                if let entryId = action.entryId, !entryId.isEmpty {
                    Task {
                        try? await session.http.resolveApproval(
                            agentId: action.agentId,
                            entryId: entryId,
                            approvalType: "command",
                            decision: "deny"
                        )
                    }
                }
                enqueueEnd(id: "approval:\(action.agentId)", immediate: true)
            case .skipActiveStep:
                Task {
                    try? await session.http.cancelActiveTool(agentId: action.agentId)
                }
            }
        }
    }

    func syncVoiceCall(session: AppSessionViewModel) {
        guard isEnabled, systemActivitiesEnabled else {
            if let id = activeCallActivityId {
                enqueueEnd(id: id, immediate: true)
                activeCallActivityId = nil
                lastCallSignature = ""
            }
            return
        }

        let engine = session.voiceCall
        guard engine.isCallActive, let agentId = engine.activeAgentId ?? session.voiceCallAgentId else {
            if let id = activeCallActivityId {
                #if DEBUG
                if debugPreviewIds.contains(id) { return }
                #endif
                enqueueEnd(id: id, immediate: true)
                activeCallActivityId = nil
                lastCallSignature = ""
            }
            return
        }

        let agent = session.home.agent(for: agentId)
        let agentName = agent?.name ?? agentId
        let activityId = "call:\(agentId)"
        let phase: RokBotLiveActivityPhase = {
            if engine.isMuted { return .muted }
            switch engine.state {
            case .connecting: return .reconnecting
            case .botSpeaking: return .speaking
            default: return .listening
            }
        }()
        let caption = engine.botTranscript.trimmingCharacters(in: .whitespacesAndNewlines)
        let startedMs = Int64(engine.callStartedAtMs ?? (Date().timeIntervalSince1970 * 1000))
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        let sig = "\(activityId)|\(phase.rawValue)|\(caption.prefix(48))"
        if sig == lastCallSignature, knownActivityIds.contains(activityId) {
            return
        }
        lastCallSignature = sig
        activeCallActivityId = activityId

        let attrs = RokBotActivityAttributes(
            activityId: activityId,
            agentId: agentId,
            agentName: agentName,
            avatarShape: agent?.avatarShape ?? "circle",
            avatarColorHex: normalizedHex(agent?.avatarColor, fallback: "#1084FE")
        )
        let state = RokBotLiveActivityContentState(
            kind: .voiceCall,
            phase: phase,
            shortText: phase == .muted ? L10n.t("已静音", "Muted") : L10n.t("通话中", "Call"),
            headline: phase == .muted
                ? L10n.t("麦克风已静音", "Microphone muted")
                : L10n.t("正在与 \(agentName) 通话", "Speaking with \(agentName)"),
            caption: caption.isEmpty ? nil : caption,
            startedAtMs: startedMs,
            updatedAtMs: nowMs,
            deepLink: RokBotLiveActivityFormatter.deepLink(for: agentId)
        )
        enqueueUpsert(id: activityId, attributes: attrs, state: state, staleDate: nil)
    }

    func clearApprovalIfViewing(agentId: String?) {
        guard let agentId, !agentId.isEmpty else { return }
        let approvalId = "approval:\(agentId)"
        #if DEBUG
        if debugPreviewIds.contains(approvalId) { return }
        #endif
        if knownActivityIds.contains(approvalId) {
            enqueueEnd(id: approvalId, immediate: true)
        }
    }

    private func buildAgentRunActivityPayload(
        for agent: AgentSummary,
        session: AppSessionViewModel,
        nowMs: Int64
    ) -> (activityId: String, attributes: RokBotActivityAttributes, state: RokBotLiveActivityContentState, showNow: Bool)? {
        let prog = agent.activeProgress
        let workers = max(0, (prog?.runningWorkers ?? 0) + (prog?.runningJobs ?? 0))
        let goalActive = prog?.goalStatus == "active"
        let mainRunning = agent.isRunning || agent.isComposingMessage
        guard mainRunning || workers > 0 || goalActive else { return nil }

        let startedMs = runStartMsByAgent[agent.id] ?? nowMs
        runStartMsByAgent[agent.id] = startedMs

        let total = prog?.total ?? 0
        let done = prog?.done ?? 0
        let hasGenuineRatio = TaskDescriptionFormatter.hasGenuineOpenTaskRatio(
            done: prog?.done,
            total: prog?.total,
            open: TaskDescriptionFormatter.effectiveOpenCount(for: prog)
        )
        let rawPhase = (prog?.phase ?? "").lowercased()
        let phase: RokBotLiveActivityPhase = workers > 0
            ? .subagents
            : (rawPhase.contains("tool") || rawPhase.contains("exec") || prog?.kind == "live_step" ? .tool : .thinking)
        let fallbackHint = lastUserTaskHints[agent.id] ?? session.lastUserTaskHints[agent.id]
        let formatted = TaskDescriptionFormatter.formatProgressHeadlineAndDetail(
            progress: prog,
            fallbackUserTask: fallbackHint,
            isRunning: mainRunning,
            isChinese: L10n.isChinese
        )
        let headline = formatted.headline
        let captionText = formatted.detail
        let liveActionHint = prog?.workersPreview.first?.activity ?? prog?.currentStep
        let shortText = TaskDescriptionFormatter.extractCapsuleShortText(
            headline: headline,
            liveAction: liveActionHint,
            isDone: phase == .done,
            isError: phase == .error,
            isApproval: phase == .waitingApproval,
            isSubagents: phase == .subagents,
            isChinese: L10n.isChinese
        )
        let resolvedLane = prog?.lane ?? (mainRunning && workers > 0 ? "hybrid" : (workers > 0 ? "worker" : "main"))
        let badgeLabel: String = {
            if workers > 0 && !mainRunning {
                return L10n.t("后台执行 · 主聊可用", "Background · Chat ready")
            }
            if workers > 0 && mainRunning {
                return L10n.t("多路并行处理", "Main + Background")
            }
            if let maxR = prog?.goalMaxRounds, maxR > 0, goalActive {
                return L10n.t("推进目标", "Working on goal")
            }
            return L10n.t("处理中", "Working")
        }()

        let activityId = "run:\(agent.id)"
        let attrs = RokBotActivityAttributes(
            activityId: activityId,
            agentId: agent.id,
            agentName: agent.name,
            avatarShape: agent.avatarShape ?? "hexagon",
            avatarColorHex: normalizedHex(agent.avatarColor, fallback: "#059669")
        )
        let state = RokBotLiveActivityContentState(
            kind: .agentRun,
            phase: phase,
            shortText: shortText,
            headline: headline,
            caption: captionText,
            progress: hasGenuineRatio ? RokBotLiveActivityProgress(done: done, total: total) : nil,
            runningWorkers: workers > 0 ? workers : nil,
            lane: resolvedLane,
            badgeLabel: badgeLabel,
            workerModel: prog?.workerModel,
            canSkipStep: mainRunning && prog?.liveStepIndex != nil,
            startedAtMs: startedMs,
            updatedAtMs: nowMs,
            deepLink: RokBotLiveActivityFormatter.deepLink(for: agent.id)
        )
        let showNow = hasGenuineRatio || workers > 0 || goalActive || knownActivityIds.contains(activityId)
        return (activityId, attrs, state, showNow)
    }

    func syncAgents(session: AppSessionViewModel, isBackgroundTransition: Bool = false) {
        guard isEnabled, systemActivitiesEnabled else { return }
        var runningIds = Set<String>()
        var approvalIds = Set<String>()
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)

        for agent in session.home.agents {
            let prog = agent.activeProgress
            if let payload = buildAgentRunActivityPayload(for: agent, session: session, nowMs: nowMs) {
                runningIds.insert(agent.id)
                let staleDate = isBackgroundTransition ? Date().addingTimeInterval(180) : nil
                if isBackgroundTransition || payload.showNow {
                    pendingStartTasks.removeValue(forKey: agent.id)?.cancel()
                    enqueueUpsert(id: payload.activityId, attributes: payload.attributes, state: payload.state, staleDate: staleDate)
                } else if pendingStartTasks[agent.id] == nil {
                    let agentId = agent.id
                    pendingStartTasks[agentId] = Task { [weak self, weak session] in
                        try? await Task.sleep(nanoseconds: 2_500_000_000)
                        guard !Task.isCancelled, let self else { return }
                        self.pendingStartTasks.removeValue(forKey: agentId)
                        guard self.isEnabled, self.systemActivitiesEnabled,
                              let activeSession = session ?? self.boundSession,
                              let latestAgent = activeSession.home.agent(for: agentId),
                              let latestPayload = self.buildAgentRunActivityPayload(
                                  for: latestAgent,
                                  session: activeSession,
                                  nowMs: Int64(Date().timeIntervalSince1970 * 1000)
                              ) else {
                            return
                        }
                        self.enqueueUpsert(
                            id: latestPayload.activityId,
                            attributes: latestPayload.attributes,
                            state: latestPayload.state,
                            staleDate: nil
                        )
                    }
                }
            }

            let needsApproval =
                agent.pendingAction != nil ||
                agent.awaitingUserResponse ||
                prog?.planStatus == "awaiting_approval" ||
                (prog?.pendingApprovals ?? 0) > 0 ||
                prog?.goalStatus == "blocked"
            let isViewingThisAgent = session.activeChatAgentId == agent.id && UIApplication.shared.applicationState == .active
            if needsApproval && !isViewingThisAgent {
                let aid = "approval:\(agent.id)"
                approvalIds.insert(aid)
                let summary: String = {
                    if prog?.planStatus == "awaiting_approval" {
                        if let t = prog?.planTitle, !t.isEmpty { return L10n.t("计划待确认：\(t)", "Review plan: \(t)") }
                        return L10n.t("计划等待确认", "Plan awaiting approval")
                    }
                    if prog?.goalStatus == "blocked" {
                        return prog?.currentStep ?? prog?.goalObjective ?? L10n.t("目标受阻等待介入", "Goal blocked")
                    }
                    return [agent.awaitingSummary, prog?.currentStep, agent.pendingAction?.kind.rawValue]
                        .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
                        .first { !$0.isEmpty } ?? L10n.t("高危操作等待确认", "Approval required")
                }()
                let approvalBadge = prog?.planStatus == "awaiting_approval"
                    ? L10n.t("计划待确认", "Review plan")
                    : prog?.goalStatus == "blocked"
                        ? L10n.t("目标受阻", "Goal blocked")
                        : L10n.t("待审批", "Review")
                let attrs = RokBotActivityAttributes(
                    activityId: aid,
                    agentId: agent.id,
                    agentName: agent.name,
                    avatarShape: agent.avatarShape ?? "sparkle",
                    avatarColorHex: normalizedHex(agent.avatarColor, fallback: "#F97316")
                )
                let state = RokBotLiveActivityContentState(
                    kind: .approval,
                    phase: .waitingApproval,
                    shortText: approvalBadge,
                    headline: summary,
                    caption: approvalBadge,
                    lane: prog?.lane,
                    badgeLabel: approvalBadge,
                    pendingApproval: RokBotLiveActivityApproval(
                        entryId: agent.pendingAction?.entryId ?? agent.id,
                        toolName: agent.pendingAction?.kind.rawValue ?? (prog?.planStatus == "awaiting_approval" ? "plan" : "approval"),
                        summary: summary
                    ),
                    startedAtMs: {
                        if let raw = agent.pendingAction?.since, raw > 0 {
                            return raw > 10_000_000_000 ? Int64(raw) : Int64(raw * 1000.0)
                        }
                        return nowMs
                    }(),
                    updatedAtMs: nowMs,
                    deepLink: RokBotLiveActivityFormatter.deepLink(for: agent.id)
                )
                enqueueUpsert(id: aid, attributes: attrs, state: state, staleDate: nil)
            }
        }

        for (agentId, task) in pendingStartTasks where !runningIds.contains(agentId) {
            task.cancel()
            pendingStartTasks.removeValue(forKey: agentId)
            runStartMsByAgent.removeValue(forKey: agentId)
        }

        let activeRunKeys = knownActivityIds.filter { $0.hasPrefix("run:") }
        for key in activeRunKeys {
            #if DEBUG
            if debugPreviewIds.contains(key) { continue }
            #endif
            let aid = String(key.dropFirst(4))
            if !runningIds.contains(aid) {
                runStartMsByAgent.removeValue(forKey: aid)
                let finalState = RokBotLiveActivityContentState(
                    kind: .agentRun,
                    phase: .done,
                    shortText: L10n.t("已完成", "Done"),
                    headline: L10n.t("任务已完成", "Task completed"),
                    startedAtMs: nowMs,
                    updatedAtMs: nowMs,
                    deepLink: RokBotLiveActivityFormatter.deepLink(for: aid)
                )
                enqueueEnd(id: key, finalState: finalState, immediate: false)
            }
        }

        let activeApprovalKeys = knownActivityIds.filter { $0.hasPrefix("approval:") }
        for key in activeApprovalKeys {
            #if DEBUG
            if debugPreviewIds.contains(key) { continue }
            #endif
            if !approvalIds.contains(key) {
                enqueueEnd(id: key, immediate: true)
            }
        }
    }

    func handleIncomingNotification(_ notif: HostNotification, session: AppSessionViewModel) {
        guard isEnabled, systemActivitiesEnabled, notif.type.lowercased() == "attention" else { return }
        let agentId = notif.agentId ?? "main"
        let agent = session.home.agent(for: agentId)
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let activityId = "approval:\(agentId)"
        let attrs = RokBotActivityAttributes(
            activityId: activityId,
            agentId: agentId,
            agentName: agent?.name ?? notif.title,
            avatarShape: agent?.avatarShape ?? "star",
            avatarColorHex: normalizedHex(agent?.avatarColor, fallback: "#F97316")
        )
        let cleanBody = TranscriptNormaliser.formatNotificationBody(notif.body)
        let state = RokBotLiveActivityContentState(
            kind: .approval,
            phase: .waitingApproval,
            shortText: "待审批",
            headline: cleanBody.isEmpty ? "高危操作等待确认" : cleanBody,
            pendingApproval: RokBotLiveActivityApproval(
                entryId: notif.id,
                toolName: "approval",
                summary: cleanBody
            ),
            startedAtMs: nowMs,
            updatedAtMs: nowMs,
            deepLink: notif.deepLink ?? RokBotLiveActivityFormatter.deepLink(for: agentId)
        )
        enqueueUpsert(id: activityId, attributes: attrs, state: state, staleDate: nil)
    }

    private func enqueueUpsert(
        id: String,
        attributes: RokBotActivityAttributes,
        state: RokBotLiveActivityContentState,
        staleDate: Date?
    ) {
        operationCoordinator.enqueue(activityId: id) { [weak self] gen in
            await self?.upsertActivity(
                id: id,
                attributes: attributes,
                state: state,
                staleDate: staleDate,
                generation: gen
            )
        }
    }

    private func enqueueEnd(
        id: String,
        finalState: RokBotLiveActivityContentState? = nil,
        immediate: Bool
    ) {
        knownActivityIds.remove(id)
        operationCoordinator.enqueue(activityId: id) { [weak self] gen in
            await self?.endActivity(
                id: id,
                finalState: finalState,
                immediate: immediate,
                generation: gen
            )
        }
    }

    private func upsertActivity(
        id: String,
        attributes: RokBotActivityAttributes,
        state: RokBotLiveActivityContentState,
        staleDate: Date?,
        generation: UInt64
    ) async {
        guard operationCoordinator.isCurrent(generation: generation, for: id) else { return }
        let content = ActivityContent(state: state, staleDate: staleDate)
        let isBg = UIApplication.shared.applicationState == .background
        let outcome = await Self.upsertActivityDetached(
            id: id,
            attributes: attributes,
            content: content,
            allowCreate: !isBg
        )
        guard operationCoordinator.isCurrent(generation: generation, for: id) else {
            refreshState()
            return
        }
        refreshState()
        switch outcome {
        case .created(let uuid):
            knownActivityIds.insert(id)
            refreshState()
            lastStatusMessage = L10n.t(
                "已创建（活跃 \(activeActivityCount) 个），请上滑回桌面或锁屏查看灵动岛",
                "Created (\(activeActivityCount) active) — swipe Home or lock screen"
            )
            let msg = "requested id=\(id) activityUUID=\(uuid) systemAllowed=\(systemActivitiesEnabled) activeCount=\(activeActivityCount)"
            print("[RokBotLiveActivity] \(msg)")
            #if DEBUG
            appendDebugLog(msg)
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                let info = Self.inspectActivityStateDetached(id: id)
                self?.activeActivityCount = info.totalCount
                self?.appendDebugLog("[postCheck 1.5s] id=\(id) state=\(info.state) totalActive=\(info.totalCount)")
            }
            #endif
        case .updated:
            knownActivityIds.insert(id)
            refreshState()
            lastStatusMessage = L10n.t(
                "已更新（活跃 \(activeActivityCount) 个），请上滑回桌面或锁屏查看灵动岛",
                "Updated (\(activeActivityCount) active) — swipe Home or lock screen"
            )
            let msg = "updated id=\(id) phase=\(state.phase.rawValue) short=\(state.shortText) systemAllowed=\(systemActivitiesEnabled) activeCount=\(activeActivityCount)"
            print("[RokBotLiveActivity] \(msg)")
            #if DEBUG
            appendDebugLog(msg)
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 1_500_000_000)
                let info = Self.inspectActivityStateDetached(id: id)
                self?.activeActivityCount = info.totalCount
                self?.appendDebugLog("[postCheck 1.5s] id=\(id) state=\(info.state) totalActive=\(info.totalCount)")
            }
            #endif
        case .skippedBackground:
            lastStatusMessage = L10n.t("应用在后台，跳过创建", "Skipped in background")
            let msg = "skipped request id=\(id) (app in background) systemAllowed=\(systemActivitiesEnabled) activeCount=\(activeActivityCount)"
            print("[RokBotLiveActivity] \(msg)")
            #if DEBUG
            appendDebugLog(msg)
            #endif
        case .failed(let message):
            lastStatusMessage = L10n.t("创建失败：\(message)", "Failed: \(message)")
            let msg = "request FAILED id=\(id) error=\(message) systemAllowed=\(systemActivitiesEnabled) activeCount=\(activeActivityCount)"
            print("[RokBotLiveActivity] \(msg)")
            #if DEBUG
            appendDebugLog(msg)
            #endif
        }
    }

    private enum UpsertOutcome: Sendable {
        case created(String)
        case updated
        case skippedBackground
        case failed(String)
    }

    nonisolated private static func upsertActivityDetached(
        id: String,
        attributes: RokBotActivityAttributes,
        content: ActivityContent<RokBotLiveActivityContentState>,
        allowCreate: Bool
    ) async -> UpsertOutcome {
        if let existing = Activity<RokBotActivityAttributes>.activities.first(where: { $0.attributes.activityId == id }) {
            await existing.update(content)
            return .updated
        }
        guard allowCreate else {
            return .skippedBackground
        }
        do {
            let created = try Activity.request(attributes: attributes, content: content, pushType: nil)
            return .created(created.id)
        } catch {
            return .failed(String(describing: error))
        }
    }

    private func endActivity(
        id: String,
        finalState: RokBotLiveActivityContentState? = nil,
        immediate: Bool,
        generation: UInt64
    ) async {
        _ = generation
        knownActivityIds.remove(id)
        let policy: ActivityUIDismissalPolicy = immediate ? .immediate : .after(Date().addingTimeInterval(30))
        let content = finalState.map { ActivityContent(state: $0, staleDate: nil) }
        let ended = await Self.endActivityDetached(id: id, content: content, policy: policy)
        refreshState()
        if ended {
            print("[RokBotLiveActivity] ended id=\(id) immediate=\(immediate)")
        }
    }

    nonisolated private static func inspectActivityStateDetached(id: String) -> (state: String, totalCount: Int) {
        let all = Activity<RokBotActivityAttributes>.activities
        let state = all.first(where: { $0.attributes.activityId == id }).map { String(describing: $0.activityState) } ?? "missing"
        return (state: state, totalCount: all.count)
    }

    nonisolated private static func endActivityDetached(
        id: String,
        content: ActivityContent<RokBotLiveActivityContentState>?,
        policy: ActivityUIDismissalPolicy
    ) async -> Bool {
        guard let existing = Activity<RokBotActivityAttributes>.activities.first(where: { $0.attributes.activityId == id }) else {
            return false
        }
        await existing.end(content, dismissalPolicy: policy)
        return true
    }

    func endAllActivities(immediate: Bool) async {
        for task in pendingStartTasks.values { task.cancel() }
        pendingStartTasks.removeAll()
        let knownSnapshot = Array(knownActivityIds)
        operationCoordinator.bumpAllGenerations(extraIds: knownSnapshot)
        knownActivityIds.removeAll()
        runStartMsByAgent.removeAll()
        lastUserTaskHints.removeAll()
        activeCallActivityId = nil
        lastCallSignature = ""
        await operationCoordinator.drainAll()
        let policy: ActivityUIDismissalPolicy = immediate ? .immediate : .default
        await Self.endAllActivitiesDetached(policy: policy)
        refreshState()
    }

    nonisolated private static func endAllActivitiesDetached(policy: ActivityUIDismissalPolicy) async {
        for act in Activity<RokBotActivityAttributes>.activities {
            await act.end(nil, dismissalPolicy: policy)
        }
    }

    private func reconcileExistingActivities() {
        knownActivityIds = Set(Activity<RokBotActivityAttributes>.activities.map { $0.attributes.activityId })
    }

    private func registerDarwinObserverIfNeeded() {
        guard !darwinObserverRegistered else { return }
        darwinObserverRegistered = true
        let center = CFNotificationCenterGetDarwinNotifyCenter()
        let name = CFNotificationName(RokBotLiveActivityConstants.actionDarwinNotificationName as CFString)
        CFNotificationCenterAddObserver(
            center,
            Unmanaged.passUnretained(self).toOpaque(),
            { _, _, _, _, _ in
                Task { @MainActor in
                    LiveActivityController.shared.handlePendingIntentActionIfAny()
                }
            },
            name.rawValue,
            nil,
            .deliverImmediately
        )
    }

    private func normalizedHex(_ raw: String?, fallback: String) -> String {
        let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("#"), trimmed.count == 7 { return trimmed }
        switch trimmed.lowercased() {
        case "blue": return "#1084FE"
        case "green": return "#059669"
        case "orange": return "#F97316"
        case "violet", "purple": return "#7C3AED"
        case "cyan", "teal": return "#0891B2"
        case "red": return "#E5484D"
        case "magenta", "pink": return "#DB2777"
        case "yellow", "amber": return "#D97706"
        case "brown": return "#9A6B4C"
        case "gray", "grey": return "#71717A"
        default: return fallback
        }
    }

    #if DEBUG
    func triggerDebugPreview(mode: String) {
        let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
        let normalized = mode.lowercased()
        refreshState()
        let startMsg = "triggerDebugPreview mode=\(normalized) isEnabled=\(isEnabled) systemAllowed=\(systemActivitiesEnabled)"
        print("[RokBotLiveActivity] \(startMsg)")
        appendDebugLog(startMsg)
        if normalized != "clear", !isEnabled {
            isEnabled = true
            UserDefaults.standard.set(true, forKey: DefaultsKey.enabled)
        }
        switch normalized {
        case "clear":
            debugPreviewIds.removeAll()
            Task { @MainActor [weak self] in
                await self?.endAllActivities(immediate: true)
                self?.refreshState()
                self?.lastStatusMessage = L10n.t("已清除所有实时活动预览", "Cleared all Live Activity previews")
                self?.appendDebugLog("cleared all previews activeCount=\(self?.activeActivityCount ?? 0)")
            }
        case "call":
            let attrs = RokBotActivityAttributes(
                activityId: "call:nova",
                agentId: "nova",
                agentName: "Nova",
                avatarShape: "circle",
                avatarColorHex: "#1084FE"
            )
            debugPreviewIds.insert(attrs.activityId)
            activeCallActivityId = attrs.activityId
            let state = RokBotLiveActivityContentState(
                kind: .voiceCall,
                phase: .listening,
                shortText: "通话中",
                headline: "正在与 Nova 通话",
                caption: "已整理好 Q4 发布清单，现在发送吗？",
                startedAtMs: nowMs - 134_000,
                updatedAtMs: nowMs,
                deepLink: RokBotLiveActivityFormatter.deepLink(for: "nova")
            )
            enqueueUpsert(id: attrs.activityId, attributes: attrs, state: state, staleDate: nil)
        case "task":
            let attrs = RokBotActivityAttributes(
                activityId: "run:atlas",
                agentId: "atlas",
                agentName: "Atlas",
                avatarShape: "hexagon",
                avatarColorHex: "#059669"
            )
            debugPreviewIds.insert(attrs.activityId)
            let state = RokBotLiveActivityContentState(
                kind: .agentRun,
                phase: .subagents,
                shortText: "整理文档",
                headline: "整理本周多端发布说明",
                caption: "正在核对多端测试结果",
                runningWorkers: 1,
                startedAtMs: nowMs - 102_000,
                updatedAtMs: nowMs,
                deepLink: RokBotLiveActivityFormatter.deepLink(for: "atlas")
            )
            enqueueUpsert(id: attrs.activityId, attributes: attrs, state: state, staleDate: nil)
        case "approval":
            let attrs = RokBotActivityAttributes(
                activityId: "approval:scout",
                agentId: "scout",
                agentName: "Scout",
                avatarShape: "star",
                avatarColorHex: "#F97316"
            )
            debugPreviewIds.insert(attrs.activityId)
            let state = RokBotLiveActivityContentState(
                kind: .approval,
                phase: .waitingApproval,
                shortText: "待审批",
                headline: "shell: rm -rf ./dist",
                caption: "高危操作等待确认",
                pendingApproval: RokBotLiveActivityApproval(
                    entryId: "debug-approval-1",
                    toolName: "shell",
                    summary: "shell: rm -rf ./dist"
                ),
                startedAtMs: nowMs - 18_000,
                updatedAtMs: nowMs,
                deepLink: RokBotLiveActivityFormatter.deepLink(for: "scout")
            )
            enqueueUpsert(id: attrs.activityId, attributes: attrs, state: state, staleDate: nil)
        default:
            triggerDebugPreview(mode: "call")
            triggerDebugPreview(mode: "task")
            triggerDebugPreview(mode: "approval")
        }
    }
    #endif
}
#endif
