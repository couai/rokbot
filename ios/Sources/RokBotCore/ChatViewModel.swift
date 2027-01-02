import Foundation

// MARK: - Composer Attachment State

public struct ComposerAttachment: Sendable, Identifiable, Equatable {
    public var id: String
    public var localPath: String
    public var name: String
    public var mimeType: String
    public var sizeBytes: Int
    public var uploadId: String
    public var progress: Double
    public var committedPath: String?
    public var error: String?

    public var isUploaded: Bool { committedPath != nil }
}

public struct SuggestionChip: Sendable, Identifiable, Equatable {
    public var id: String
    public var text: String
    public var kind: String // "phrase" | "ai" | "frequent"
}

public struct FormDraftState: Sendable, Equatable {
    public var stepIndex: Int = 0
    public var stepSelections: [Int: [String]] = [:]
    public var stepCustomInputs: [Int: String] = [:]
    public var fieldValues: [String: String] = [:]
    public var multiFieldSelections: [String: [String]] = [:]

    public init(
        stepIndex: Int = 0,
        stepSelections: [Int: [String]] = [:],
        stepCustomInputs: [Int: String] = [:],
        fieldValues: [String: String] = [:],
        multiFieldSelections: [String: [String]] = [:]
    ) {
        self.stepIndex = stepIndex
        self.stepSelections = stepSelections
        self.stepCustomInputs = stepCustomInputs
        self.fieldValues = fieldValues
        self.multiFieldSelections = multiFieldSelections
    }
}

// MARK: - Adaptive Stream Flush Pacer (50ms..500ms, maxDutyCycle = 0.5, relaxWeight = 0.25)

public struct StreamFlushPacer: Sendable, Equatable {
    public let minIntervalMs: Double
    public let maxIntervalMs: Double
    public let maxDutyCycle: Double
    public let relaxWeight: Double
    public private(set) var currentIntervalMs: Double

    public init(
        minIntervalMs: Double = 50,
        maxIntervalMs: Double = 500,
        maxDutyCycle: Double = 0.5,
        relaxWeight: Double = 0.25
    ) {
        self.minIntervalMs = max(1, minIntervalMs)
        self.maxIntervalMs = max(self.minIntervalMs, maxIntervalMs)
        self.maxDutyCycle = max(0.05, min(1.0, maxDutyCycle))
        self.relaxWeight = max(0.01, min(1.0, relaxWeight))
        self.currentIntervalMs = self.minIntervalMs
    }

    @discardableResult
    public mutating func recordFlush(durationMs: Double) -> Double {
        let boundedDuration = max(0, durationMs)
        let target = min(maxIntervalMs, max(minIntervalMs, boundedDuration / maxDutyCycle))
        if target >= currentIntervalMs {
            currentIntervalMs = target
        } else {
            let next = currentIntervalMs + relaxWeight * (target - currentIntervalMs)
            currentIntervalMs = min(maxIntervalMs, max(minIntervalMs, next))
        }
        return currentIntervalMs
    }

    public mutating func reset() {
        currentIntervalMs = minIntervalMs
    }
}

// MARK: - Unified Ghost Completion 64-Entry LRU Cache & Sanitizer

public struct GhostCompletionLRUCache: Sendable {
    public let capacity: Int
    private var values: [String: String] = [:]
    private var order: [String] = []

    public init(capacity: Int = 64) {
        self.capacity = max(1, capacity)
    }

    public var count: Int { order.count }

    public mutating func get(_ key: String) -> String? {
        guard let val = values[key] else { return nil }
        order.removeAll { $0 == key }
        order.append(key)
        return val
    }

    public mutating func put(_ key: String, value: String) {
        guard !key.isEmpty, !value.isEmpty else { return }
        values[key] = value
        order.removeAll { $0 == key }
        order.append(key)
        while order.count > capacity {
            let oldest = order.removeFirst()
            values.removeValue(forKey: oldest)
        }
    }

    public mutating func clear() {
        values.removeAll()
        order.removeAll()
    }
}

public enum GhostCompletionHelper {
    public static func isAssistantOfferPhrase(_ text: String) -> Bool {
        let lower = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let patterns = [
            "要不要我", "需要我帮", "我可以帮你", "我来帮你", "是否需要我", "要我帮你", "请问需要",
            "would you like me", "shall i ", "do you want me to", "can i help", "let me know if you",
        ]
        return patterns.contains { lower.contains($0) }
    }

    public static func sanitize(draft: String, raw: String) -> String {
        let clean = raw.replacingOccurrences(of: "\r", with: " ").replacingOccurrences(of: "\n", with: " ")
        let trimmedEnd = clean.replacingOccurrences(of: #"\s+$"#, with: "", options: .regularExpression)
        guard !trimmedEnd.trimmingCharacters(in: .whitespaces).isEmpty else { return "" }

        var candidate = trimmedEnd
        // If server echoes the draft prefix, slice it off cleanly.
        if candidate.count > draft.count, candidate.lowercased().hasPrefix(draft.lowercased()) {
            candidate = String(candidate.dropFirst(draft.count))
        }
        guard !candidate.trimmingCharacters(in: .whitespaces).isEmpty else { return "" }

        if !isAssistantOfferPhrase(draft) && isAssistantOfferPhrase(draft + candidate) { return "" }
        let normDraft = draft.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let normComp = candidate.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if normDraft.count >= 4 {
            let prefixLen = max(1, (normDraft.count * 3) / 4)
            if normComp.hasPrefix(String(normDraft.prefix(prefixLen))) { return "" }
        }
        return candidate
    }

    public static func sliceForward(previousDraft: String, newDraft: String, previousGhost: String) -> String? {
        guard !previousGhost.isEmpty, newDraft.count > previousDraft.count, newDraft.hasPrefix(previousDraft) else {
            return nil
        }
        let typedSuffix = String(newDraft.dropFirst(previousDraft.count))
        guard !typedSuffix.isEmpty, previousGhost.hasPrefix(typedSuffix) else { return nil }
        let remaining = String(previousGhost.dropFirst(typedSuffix.count))
        return remaining.isEmpty ? nil : remaining
    }
}

// MARK: - Chat ViewModel (UX_SPEC §4)

@MainActor
@Observable
public final class ChatViewModel {
    public let agentId: String
    public private(set) var entries: [TranscriptEntry] = [] {
        didSet {
            recomputeDerivedEntryCaches()
        }
    }
    private var cachedVisibleEntries: [TranscriptEntry] = []
    public private(set) var entriesRevision: Int = 0
    private var entriesById: [String: TranscriptEntry] = [:]
    private var cachedIsStreamingAssistantText: Bool = false
    public var streamingRepliesEnabled: Bool = false {
        didSet {
            if oldValue != streamingRepliesEnabled {
                recomputeDerivedEntryCaches()
            }
        }
    }
    private var cachedBottomStreamingLength: Int = 0
    private var cachedTailUserMessageFailed: Bool = false
    private var cachedQueuedDividerEntryId: String? = nil
    public private(set) var pendingApprovalsCount: Int = 0
    private var tailSaveTask: Task<Void, Never>?
    private var isTailDirty: Bool = false
    public private(set) var nextBeforeSeq: Double?
    public private(set) var windowReachesBoundary: Bool = true
    public private(set) var isLoadingInitial: Bool = false
    public private(set) var isRefreshingInitial: Bool = false
    public private(set) var isLoadingOlder: Bool = false
    public private(set) var olderLoadError: String?
    private var hasLoadedServerWindow: Bool = false
    public private(set) var isRunning: Bool = false {
        didSet {
            if oldValue != isRunning {
                recomputeQueuedDividerCache()
            }
        }
    }
    public private(set) var firstNewEntryId: String?
    public private(set) var unreadBelowCount: Int = 0
    public private(set) var firstArrivalEntryId: String?
    public var isReaderPinnedToBottom: Bool = true
    public private(set) var taskProgressText: String?
    public private(set) var activeProgress: AgentActiveProgress?
    public private(set) var activeBackgroundTasks: Int = 0
    public private(set) var activeToolName: String?
    public private(set) var isThinkingActive: Bool = false
    public var formDrafts: [String: FormDraftState] = [:]
    public private(set) var formErrorByEntryId: [String: String] = [:]
    public private(set) var resolvingApprovalIds: Set<String> = []
    public private(set) var approvalErrorByEntryId: [String: String] = [:]
    public private(set) var isLoadingTTS: Bool = false
    public private(set) var isTranscribingDictation: Bool = false
    private var dictationBaseText: String = ""
    private var dictationStreamTask: Task<Void, Never>?
    private var lastPartialWavBytes: Int = 0
    private var lastPartialTranscript: String = ""

    // Composer & drafts
    public private(set) var composerExternalRevision: Int = 0
    private var isSyncingComposerTextFromEditor: Bool = false

    public var composerText: String = "" {
        didSet {
            if !isSyncingComposerTextFromEditor {
                composerExternalRevision &+= 1
            }
            let oldVal = oldValue
            onComposerTextChanged(previousText: oldVal)
        }
    }

    /// Updates `composerText` from the native UITextView editor without bumping
    /// `composerExternalRevision`, avoiding stale SwiftUI writebacks during typing or IME composition.
    public func updateComposerTextFromEditor(_ nextText: String) {
        isSyncingComposerTextFromEditor = true
        defer { isSyncingComposerTextFromEditor = false }
        if composerText != nextText {
            composerText = nextText
        }
    }
    public var quote: DraftQuote? {
        didSet {
            guard !isHydratingRemoteDraft else { return }
            let changed = oldValue?.entryId != quote?.entryId || oldValue?.excerpt != quote?.excerpt
            guard changed else { return }
            isSuggestionsDismissed = false
            dismissedSuggestionKey = nil
            if !isRunning && composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                suggestionDebounceTask?.cancel()
                suggestionDebounceTask = Task { [weak self] in
                    try? await Task.sleep(nanoseconds: 120_000_000)
                    guard !Task.isCancelled else { return }
                    await self?.prefetchSuggestions()
                }
            }
        }
    }
    public private(set) var attachments: [ComposerAttachment] = []
    public var suggestionSettings = SuggestionSettings()
    public var isEditingMessage: Bool = false {
        didSet {
            if isEditingMessage {
                dismissGhostCompletion(rememberDraft: false)
            }
        }
    }
    public private(set) var ghostCompletion: String?
    public private(set) var suggestions: [SuggestionChip] = []
    public private(set) var completionCandidates: [String] = []
    public private(set) var isSuggestionsLoading: Bool = false
    public private(set) var isSuggestionsDismissed: Bool = false
    public private(set) var lastSuggestionSource: String = ""
    public var hasDisplayableAISuggestions: Bool {
        suggestions.contains { $0.kind != "phrase" && $0.kind != "quick_phrase" }
    }

    private struct CachedSuggestionsEntry {
        var chips: [SuggestionChip]
        var completionCandidates: [String]
        var at: Date
    }

    private static var suggestionMemoryCache: [String: CachedSuggestionsEntry] = [:]
    private static var suggestionMemoryOrder: [String] = []
    private static let suggestionMemoryCapacity = 40
    private static let suggestionMemoryTTL: TimeInterval = 24 * 60 * 60

    public static func clearSuggestionMemoryCache() {
        suggestionMemoryCache.removeAll()
        suggestionMemoryOrder.removeAll()
    }

    static var suggestionMemoryCacheCountForTesting: Int {
        suggestionMemoryCache.count
    }

    private static func readSuggestionCache(_ key: String) -> CachedSuggestionsEntry? {
        guard let entry = suggestionMemoryCache[key] else { return nil }
        if Date().timeIntervalSince(entry.at) > suggestionMemoryTTL {
            suggestionMemoryCache.removeValue(forKey: key)
            suggestionMemoryOrder.removeAll { $0 == key }
            return nil
        }
        suggestionMemoryOrder.removeAll { $0 == key }
        suggestionMemoryOrder.append(key)
        return entry
    }

    private static func writeSuggestionCache(_ key: String, entry: CachedSuggestionsEntry) {
        suggestionMemoryCache[key] = entry
        suggestionMemoryOrder.removeAll { $0 == key }
        suggestionMemoryOrder.append(key)
        while suggestionMemoryOrder.count > suggestionMemoryCapacity {
            let evicted = suggestionMemoryOrder.removeFirst()
            suggestionMemoryCache.removeValue(forKey: evicted)
        }
    }

    // Multi-select & delete
    public var isMultiSelectMode: Bool = false
    public var selectedIds: Set<String> = []

    // Search in chat & jump state
    public var searchQuery: String = ""
    public private(set) var searchHits: [SearchHit] = []
    public private(set) var searchResponse: SearchConversationResponse?
    public var pendingJumpEntryId: String?
    public var pendingJumpAgentId: String?

    // Outbox & link preview & voice replay state
    public private(set) var failedOutboxItems: [OutboxItem] = []
    @ObservationIgnored public private(set) var linkPreviewsByUrl: [String: LinkPreviewData] = [:]
    public static let maxCachedLinkPreviews = 128
    public private(set) var replayingTurnId: String?

    // Tool outputs keyed by toolCallId
    public private(set) var toolResultsByCallId: [String: TranscriptEntry] = [:]

    // Quick model switcher state
    public struct ModelSwitchFeedback: Sendable, Equatable {
        public var message: String
        public var isNextTurn: Bool
        public var isError: Bool

        public init(message: String, isNextTurn: Bool = false, isError: Bool = false) {
            self.message = message
            self.isNextTurn = isNextTurn
            self.isError = isError
        }
    }
    public private(set) var modelSwitchBusy: Bool = false
    public private(set) var refreshingOAuthProfileIds: Set<String> = []
    public private(set) var modelSwitchNotice: ModelSwitchFeedback?
    private var modelNoticeClearTask: Task<Void, Never>?

    public var voiceCall: VoiceCallEngine { session.voiceCall }
    public let audioHelper = AudioHelper()

    private let session: AppSessionViewModel
    private let http: RokBotHTTPClient
    private let store: PersistenceStore
    private var hostId: String = ""
    private var chatListenerToken: UUID?
    private var lastViewedAtOnOpen: Double = 0
    private var explicitManualUnreadEntryId: String? = nil
    private var draftSaveTask: Task<Void, Never>?
    private var remoteDraftSyncTask: Task<Void, Never>?
    private var isHydratingRemoteDraft = false
    private var completionTask: Task<Void, Never>?
    private var ghostCache = GhostCompletionLRUCache(capacity: 64)
    private var dismissedGhostDraft: String?
    private var suggestionDebounceTask: Task<Void, Never>?
    private var suggestionBusyRetryTask: Task<Void, Never>?
    private var initialLoadRetryTask: Task<Void, Never>?
    private var suggestionRequestSeq: Int = 0
    private var inFlightSuggestionKey: String?
    private var dismissedSuggestionKey: String?
    private var streamFlushPacer = StreamFlushPacer(minIntervalMs: 66, maxIntervalMs: 500, maxDutyCycle: 0.5, relaxWeight: 0.25)
    private var pendingReasoningDeltas: [String: String] = [:]
    private var pendingReasoningOrder: [String] = []
    private var pendingStreamingEntries: [String: TranscriptEntry] = [:]
    private var transcriptRevision: Int = 0
    private var entryRevisions: [String: Int] = [:]
    private var removedRevisions: [String: Int] = [:]
    private var inFlightSendNonces: Set<String> = []
    private var streamFlushTask: Task<Void, Never>?
    private var lastStreamFlushNs: UInt64 = 0
    private var uploadTasks: [String: Task<Void, Never>] = [:]
    private var sendTasks: [String: Task<Void, Never>] = [:]
    private var inFlightLinkPreviewTasks: [String: Task<LinkPreviewData?, Never>] = [:]
    private var linkPreviewOrder: [String] = []
    private let attachmentResourceBox = AttachmentResourceCleanupBox()

    package final class AttachmentResourceCleanupBox: @unchecked Sendable {
        private let lock = NSLock()
        private var tasks: [String: Task<Void, Never>] = [:]
        private var tempURLs: [String: URL] = [:]
        private var securityScopedURLs: [String: URL] = [:]
        private var cleanedIds: Set<String> = []
        private var cleanedAll = false

        package init() {}

        package func isCleanedUp(id: String) -> Bool {
            lock.withLock { cleanedAll || cleanedIds.contains(id) }
        }

        package func trackTask(_ task: Task<Void, Never>, for id: String) {
            let shouldCancel = lock.withLock { () -> Bool in
                if cleanedAll || cleanedIds.contains(id) {
                    return true
                }
                tasks[id] = task
                return false
            }
            if shouldCancel {
                task.cancel()
            }
        }

        package func removeTask(for id: String) {
            _ = lock.withLock { tasks.removeValue(forKey: id) }
        }

        package func trackTempURL(_ url: URL, for id: String) {
            let shouldDelete = lock.withLock { () -> Bool in
                if cleanedAll || cleanedIds.contains(id) {
                    return true
                }
                tempURLs[id] = url
                return false
            }
            if shouldDelete {
                try? FileManager.default.removeItem(at: url)
            }
        }

        package func trackSecurityScopedURL(_ url: URL, for id: String) {
            let shouldStop = lock.withLock { () -> Bool in
                if cleanedAll || cleanedIds.contains(id) {
                    return true
                }
                securityScopedURLs[id] = url
                return false
            }
            if shouldStop {
                url.stopAccessingSecurityScopedResource()
            }
        }

        package func releaseSecurityScope(for id: String) {
            let scoped = lock.withLock { securityScopedURLs.removeValue(forKey: id) }
            scoped?.stopAccessingSecurityScopedResource()
        }

        package func cleanup(id: String) {
            let (task, temp, scoped) = lock.withLock {
                cleanedIds.insert(id)
                return (
                    tasks.removeValue(forKey: id),
                    tempURLs.removeValue(forKey: id),
                    securityScopedURLs.removeValue(forKey: id)
                )
            }
            task?.cancel()
            if let temp {
                try? FileManager.default.removeItem(at: temp)
            }
            scoped?.stopAccessingSecurityScopedResource()
        }

        package func cleanupAll() {
            let (allTasks, allTemps, allScoped) = lock.withLock {
                cleanedAll = true
                let ts = Array(tasks.values)
                let temps = Array(tempURLs.values)
                let scoped = Array(securityScopedURLs.values)
                tasks.removeAll()
                tempURLs.removeAll()
                securityScopedURLs.removeAll()
                return (ts, temps, scoped)
            }
            for task in allTasks {
                task.cancel()
            }
            for url in allTemps {
                try? FileManager.default.removeItem(at: url)
            }
            for url in allScoped {
                url.stopAccessingSecurityScopedResource()
            }
        }
    }

    deinit {
        attachmentResourceBox.cleanupAll()
    }

    package var activeUploadTaskCountForTesting: Int {
        uploadTasks.count
    }

    package var linkPreviewCacheOrderCountForTesting: Int {
        linkPreviewOrder.count
    }
    private var outboxEntries: [OutboxItem] = [] {
        didSet { failedOutboxItems = outboxEntries }
    }

    public init(agentId: String, session: AppSessionViewModel) {
        self.agentId = agentId
        self.session = session
        self.http = session.http
        self.store = session.store
    }

    public var failedOutboxCount: Int { failedOutboxItems.count }

    public var hasDraft: Bool {
        !composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || quote != nil || !attachments.isEmpty
    }

    public var isLoading: Bool {
        isLoadingInitial || isRefreshingInitial
    }

    public var isGroupChat: Bool {
        session.home.agent(for: agentId)?.isGroup == true
    }

    public var modelSummary: ModelSummaryResponse? {
        session.modelSummary
    }

    public var effectiveModelRoute: (route: ModelRoute?, isCustom: Bool) {
        guard let summary = session.modelSummary else { return (nil, false) }
        return summary.effectiveRoute(forAgent: agentId)
    }

    public var effectiveModelProfile: ModelSummaryProfile? {
        guard let summary = session.modelSummary else { return nil }
        return summary.profile(for: effectiveModelRoute.route?.profileId)
    }

    public var activeModelDisplayLabel: String {
        if let profile = effectiveModelProfile {
            return profile.name
        }
        if let pid = effectiveModelRoute.route?.profileId, !pid.isEmpty {
            return pid
        }
        return L10n.t("未配置模型", "No model")
    }

    public var activeEffortDisplayLabel: String? {
        guard let effort = effectiveModelRoute.route?.effort, !effort.isEmpty else { return nil }
        if effort == "default" { return nil }
        return ModelSummaryProfile.effortLabel(effort)
    }

    public func refreshModelSummaryIfNeeded() async {
        if session.modelSummary == nil {
            await session.loadModelSummary()
        }
    }

    @discardableResult
    public func switchModelRoute(profileId: String?, effort: String? = nil) async throws -> SetBotModelRouteResult {
        modelSwitchBusy = true
        defer { modelSwitchBusy = false }
        do {
            let result = try await session.switchBotModelRoute(
                agentId: agentId,
                profileId: profileId,
                effort: effort
            )
            let resolvedName: String = {
                if let profile = session.modelSummary?.profile(for: result.route?.profileId ?? profileId) {
                    return profile.name
                }
                if let pid = result.route?.profileId, !pid.isEmpty {
                    return pid
                }
                return L10n.t("主机默认模型", "host default")
            }()
            let message: String
            if result.isNextTurn {
                message = L10n.t("将在下一轮生效 · \(resolvedName)", "Applied for next turn · \(resolvedName)")
            } else if profileId == nil || profileId?.isEmpty == true {
                message = L10n.t("已恢复默认 · \(resolvedName)", "Using host default · \(resolvedName)")
            } else {
                message = L10n.t("已切换至 \(resolvedName)", "Switched to \(resolvedName)")
            }
            setModelSwitchNotice(ModelSwitchFeedback(message: message, isNextTurn: result.isNextTurn, isError: false))
            return result
        } catch {
            setModelSwitchNotice(ModelSwitchFeedback(message: error.localizedDescription, isNextTurn: false, isError: true))
            throw error
        }
    }

    public func clearModelSwitchNotice() {
        modelNoticeClearTask?.cancel()
        modelNoticeClearTask = nil
        modelSwitchNotice = nil
    }

    @discardableResult
    public func refreshModelOAuth(profileId: String, providerId: String? = nil) async throws -> JSONValue {
        refreshingOAuthProfileIds.insert(profileId)
        modelSwitchBusy = true
        defer {
            refreshingOAuthProfileIds.remove(profileId)
            modelSwitchBusy = false
        }
        do {
            let res = try await http.refreshModelOAuth(profileId: profileId, providerId: providerId)
            await session.loadModelSummary()
            let resolvedName = session.modelSummary?.profile(for: profileId)?.name ?? profileId
            setModelSwitchNotice(ModelSwitchFeedback(
                message: L10n.t("OAuth 凭证已刷新 · \(resolvedName)", "OAuth refreshed · \(resolvedName)"),
                isNextTurn: false,
                isError: false
            ))
            return res
        } catch {
            setModelSwitchNotice(ModelSwitchFeedback(
                message: error.localizedDescription,
                isNextTurn: false,
                isError: true
            ))
            throw error
        }
    }

    private func setModelSwitchNotice(_ feedback: ModelSwitchFeedback) {
        modelNoticeClearTask?.cancel()
        modelSwitchNotice = feedback
        modelNoticeClearTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: feedback.isNextTurn ? 6_000_000_000 : 3_200_000_000)
            guard !Task.isCancelled else { return }
            self?.modelSwitchNotice = nil
        }
    }

    public func jumpToEntry(_ entryId: String, agentId targetAgentId: String? = nil) {
        pendingJumpEntryId = entryId
        pendingJumpAgentId = targetAgentId ?? agentId
    }

    public func consumePendingJumpEntryId(for targetAgentId: String? = nil) -> String? {
        guard !isLoading else { return nil }
        let expectedAgentId = targetAgentId ?? agentId
        guard expectedAgentId == agentId else { return nil }
        defer {
            pendingJumpEntryId = nil
            pendingJumpAgentId = nil
        }
        guard let id = pendingJumpEntryId, !id.isEmpty else { return nil }
        if let pairedAgent = pendingJumpAgentId, pairedAgent != expectedAgentId {
            return nil
        }
        return id
    }

    public var visibleEntries: [TranscriptEntry] {
        cachedVisibleEntries
    }

    public var isStreamingAssistantText: Bool {
        cachedIsStreamingAssistantText
    }

    public var bottomStreamingLength: Int {
        cachedBottomStreamingLength
    }

    public var tailUserMessageFailed: Bool {
        cachedTailUserMessageFailed
    }

    private func recomputeDerivedEntryCaches() {
        var visible: [TranscriptEntry] = []
        visible.reserveCapacity(entries.count)
        var byId: [String: TranscriptEntry] = Dictionary(minimumCapacity: entries.count)
        var streamingAssistant = false
        var tailUserFailed = false
        var queuedDividerId: String? = nil
        var pendingApprovals = 0

        for entry in entries {
            byId[entry.id] = entry
            guard TranscriptNormaliser.isVisibleInChat(entry) else { continue }
            let isStreamingAssistant = entry.isStreaming && entry.role != "user"
                && (entry.kind == "message" || entry.kind == "send-message" || entry.kind == "agent-message")
            if isStreamingAssistant && !streamingRepliesEnabled {
                // Keep activity row alive while hiding partial streaming text until finalized.
                streamingAssistant = true
                continue
            }
            visible.append(entry)
            if !streamingAssistant && isStreamingAssistant {
                streamingAssistant = true
            }
            if entry.role == "user" || entry.kind == "user-attachment" {
                tailUserFailed = (entry.localSendStatus == .failed)
            }
            if queuedDividerId == nil && (entry.isQueued || (entry.localSendStatus == .sending && isRunning)) {
                queuedDividerId = entry.id
            }
            if entry.approval?.status == .pending {
                pendingApprovals += 1
            }
        }

        let bottomLen: Int
        if let last = visible.last {
            bottomLen = (last.content ?? "").count + (last.isStreaming ? 1 : 0)
        } else {
            bottomLen = 0
        }

        cachedVisibleEntries = visible
        entriesById = byId
        cachedIsStreamingAssistantText = streamingAssistant
        cachedBottomStreamingLength = bottomLen
        cachedTailUserMessageFailed = tailUserFailed
        cachedQueuedDividerEntryId = queuedDividerId
        pendingApprovalsCount = pendingApprovals
        entriesRevision &+= 1
    }

    private func recomputeQueuedDividerCache() {
        cachedQueuedDividerEntryId = cachedVisibleEntries.first(where: { isQueuedEntry($0) })?.id
    }

    public var canSend: Bool {
        let hasText = !composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let hasAttachments = !attachments.isEmpty
        let allUploaded = attachments.allSatisfy { $0.isUploaded }
        return (hasText || hasAttachments) && allUploaded
    }

    public func onAppear() async {
        hostId = session.hostProfile?.hostId ?? ""
        voiceCall.configure(hostId: hostId)
        explicitManualUnreadEntryId = nil
        firstNewEntryId = nil
        // Drain both session and home pending jump slots together so neither stays stale
        // when switching to a different Bot (session.consumePendingJumpEntryId short-circuits `??`).
        let sessionPending = session.pendingJumpEntryId
        let homePending = session.home.consumePendingJumpEntryId()
        session.pendingJumpEntryId = nil
        if let pending = sessionPending ?? homePending, !pending.isEmpty {
            if session.activeChatAgentId == nil || session.activeChatAgentId == agentId {
                pendingJumpEntryId = pending
                pendingJumpAgentId = agentId
            }
        }
        if let agent = session.home.agent(for: agentId) {
            isRunning = agent.isRunning || agent.isComposingMessage
            if agent.lastMessageAuthorId == "user" && !agent.hasUnread && agent.unreadCount == 0 {
                lastViewedAtOnOpen = 0
            } else if agent.hasUnread || agent.unreadCount > 0 {
                lastViewedAtOnOpen = agent.lastViewedAt
            } else if (agent.lastMessageAt ?? 0) > 0 {
                lastViewedAtOnOpen = 0
            } else {
                lastViewedAtOnOpen = agent.lastViewedAt
            }
            activeProgress = agent.activeProgress
            taskProgressText = agent.progressText ?? agent.activeProgress?.headline
            recomputeBackgroundTasks()
        }

        // Synchronously hydrate from in-memory SSE/prefetch cache on Frame 0 so newly arrived messages appear immediately.
        if let memoryCached = session.cachedTranscriptTail(for: agentId), !memoryCached.isEmpty {
            applyTranscriptList(memoryCached, replace: true)
            computeFirstNewDivider()
        }

        chatListenerToken = session.registerChatListeners(
            transcript: { [weak self] event in
                self?.handleSSE(event)
            },
            extras: { _ in },
            refreshTail: { [weak self] in
                guard let self else { return }
                Task { @MainActor in
                    await self.refreshTailOnResume()
                }
            },
            optimisticVoiceReceipt: { [weak self] targetAgentId, receipt in
                guard let self, targetAgentId == self.agentId else { return }
                self.appendOptimisticVoiceCallReceipt(receipt)
            },
            outboxFlushed: { [weak self] targetAgentId, outboxId, clientNonce in
                guard let self, targetAgentId == self.agentId else { return }
                self.reconcileFlushedOutboxItem(id: outboxId, clientNonce: clientNonce)
            }
        )

        // Launch server window fetch immediately in parallel with disk cache/draft/outbox hydration.
        async let initialWindowTask: Void = loadInitialWindow()

        if !hostId.isEmpty {
            async let cachedTask = store.loadTail(hostId: hostId, agentId: agentId)
            async let draftTask = store.loadDraft(hostId: hostId, agentId: agentId)
            async let outboxTask = store.loadOutbox(hostId: hostId)
            let (cached, draft, loadedOutbox) = await (cachedTask, draftTask, outboxTask)
            if entries.isEmpty && !cached.isEmpty {
                applyTranscriptList(cached, replace: true)
                computeFirstNewDivider()
            }
            if let hit = Self.readSuggestionCache(currentSuggestionCacheKey()) {
                self.suggestions = hit.chips
                self.completionCandidates = hit.completionCandidates
            }
            if let draft {
                composerText = draft.text
                quote = draft.quote
                attachments = draft.attachments.map {
                    ComposerAttachment(
                        id: $0.id,
                        localPath: $0.localPath,
                        name: $0.name,
                        mimeType: $0.mimeType,
                        sizeBytes: $0.size,
                        uploadId: $0.uploadId,
                        progress: $0.committedPath != nil ? 1.0 : 0.0,
                        committedPath: $0.committedPath,
                        error: nil
                    )
                }
            }
            outboxEntries = loadedOutbox.filter { $0.agentId == agentId }
            mergeOutboxIntoEntries()
        }

        await initialWindowTask

        // Defer secondary metadata requests until after the chat window renders so openAgentWindowed has zero contention.
        let shouldCheckRemoteDraft = composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && quote == nil && attachments.isEmpty
        let shouldPrefetch = !isRunning
        async let remoteDraftTask: RokBotHTTPClient.RemoteAgentDraft? = shouldCheckRemoteDraft ? (try? http.getAgentDraft(agentId: agentId)) : nil
        async let pluginRuntimeTask: Void = session.refreshPluginRuntime(agentId: agentId)
        async let prefetchSugTask: Void = { @MainActor in
            if shouldPrefetch {
                await self.prefetchSuggestions()
            }
        }()

        let (remoteDraft, _, _) = await (remoteDraftTask, pluginRuntimeTask, prefetchSugTask)

        if let remote = remoteDraft,
           (!remote.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !(remote.replyTo ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty),
           composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
           quote == nil,
           attachments.isEmpty {
            isHydratingRemoteDraft = true
            composerText = remote.text
            if let replyId = remote.replyTo, !replyId.isEmpty {
                let excerpt = entriesById[replyId]?.content ?? ""
                quote = DraftQuote(entryId: replyId, excerpt: String(excerpt.prefix(120)))
            }
            isHydratingRemoteDraft = false
            if !hostId.isEmpty {
                let draftToSave = AgentDraft(text: composerText, quote: quote, attachments: [])
                let hid = hostId
                let aid = agentId
                let storeRef = store
                Task.detached(priority: .utility) {
                    try? await storeRef.saveDraft(draftToSave, hostId: hid, agentId: aid)
                }
            }
        }

        for receipt in session.consumeOptimisticVoiceReceipts(for: agentId) {
            appendOptimisticVoiceCallReceipt(receipt)
        }
    }

    public func onDisappear() {
        let shouldSyncRead = explicitManualUnreadEntryId == nil
        let closingWatermark = max(Date().timeIntervalSince1970 * 1000, entries.map(\.timestampMs).max() ?? 0)
        pendingJumpEntryId = nil
        pendingJumpAgentId = nil
        explicitManualUnreadEntryId = nil
        if shouldSyncRead {
            session.home.markAgentReadLocally(id: agentId, nowMs: closingWatermark)
            session.syncActiveChatReadDebounced(agentId: agentId, force: true)
        }
        flushDraftSaveSync()
        flushTailSaveNow()
        if let token = chatListenerToken {
            session.clearChatListeners(token: token)
            chatListenerToken = nil
        }
        completionTask?.cancel()
        suggestionDebounceTask?.cancel()
        suggestionBusyRetryTask?.cancel()
        initialLoadRetryTask?.cancel()
        streamFlushTask?.cancel()
        streamFlushTask = nil
        pendingReasoningDeltas.removeAll()
        pendingReasoningOrder.removeAll()
        pendingStreamingEntries.removeAll()
        streamFlushPacer.reset()
        if audioHelper.isRecording || dictationStreamTask != nil {
            cancelDictation()
        }
        audioHelper.stopPlayback()
        Task { await session.home.refreshDraftIndicator(for: agentId) }
    }

    // MARK: - Windowed Loading (§2.3)

    public func loadInitialWindow() async {
        initialLoadRetryTask?.cancel()
        isLoadingInitial = entries.isEmpty
        isRefreshingInitial = true
        defer {
            isLoadingInitial = false
            isRefreshingInitial = false
        }

        do {
            let fetchStartRevision = transcriptRevision
            let page = try await http.openAgentWindowed(id: agentId, limit: 80)
            flushPendingStreamBuffersNow()
            let existingCursorAuthoritative = hasLoadedServerWindow && nextBeforeSeq == nil
            let merged = Self.mergeRefreshedWindow(
                existing: entries,
                fresh: page.entries,
                existingNextBeforeSeq: nextBeforeSeq,
                freshNextBeforeSeq: page.nextBeforeSeq,
                fetchStartRevision: fetchStartRevision,
                entryRevisions: entryRevisions,
                removedRevisions: removedRevisions,
                inFlightNonces: inFlightSendNonces,
                existingCursorAuthoritative: existingCursorAuthoritative
            )
            let preservedAuthoritativeBoundary = existingCursorAuthoritative && merged.nextBeforeSeq == nil && page.nextBeforeSeq != nil
            nextBeforeSeq = merged.nextBeforeSeq
            windowReachesBoundary = preservedAuthoritativeBoundary
                ? windowReachesBoundary
                : (merged.nextBeforeSeq == nil ? true : page.windowReachesBoundary)
            hasLoadedServerWindow = true
            olderLoadError = nil
            applyTranscriptList(merged.entries, replace: true)
            computeFirstNewDivider()
            let prewarmTexts = page.entries.compactMap { e in
                (!e.isStreaming && e.role != "user") ? e.content : nil
            }
            if !prewarmTexts.isEmpty {
                Task.detached(priority: .utility) {
                    MarkdownBlockParser.prewarmBlocks(for: prewarmTexts)
                }
            }
            let cleanTail = entries.filter { $0.localSendStatus == nil }
            session.updateTranscriptTailCache(agentId: agentId, entries: cleanTail)
            let readWatermarkMs = max(Date().timeIntervalSince1970 * 1000, cleanTail.last?.timestampMs ?? 0)
            session.home.markAgentReadLocally(id: agentId, nowMs: readWatermarkMs)
            try? await http.markAgentViewed(id: agentId)
            try? await http.markAgentRead(id: agentId)
            if !hostId.isEmpty {
                try? await store.saveTail(cleanTail, hostId: hostId, agentId: agentId)
            }
        } catch {
            // Keep cached tail and schedule a single fast retry on transient failure.
            scheduleInitialLoadRetry()
        }
    }

    private func scheduleInitialLoadRetry(attempt: Int = 0) {
        guard attempt < 2 else { return }
        initialLoadRetryTask?.cancel()
        let delayNs: UInt64 = attempt == 0 ? 700_000_000 : 1_800_000_000
        initialLoadRetryTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: delayNs)
            guard let self, !Task.isCancelled else { return }
            await self.refreshTailOnResume(allowRetry: attempt == 0, retryAttempt: attempt + 1)
        }
    }

    public static func shouldReconcileOptimisticEntry(
        local: TranscriptEntry,
        incoming: TranscriptEntry
    ) -> Bool {
        guard let nonce = local.clientNonce, !nonce.isEmpty, incoming.clientNonce == nonce else {
            return false
        }
        let localHasText = !(local.content ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if localHasText {
            return incoming.kind == "message" && incoming.role == "user"
        }
        return incoming.kind == "user-attachment"
            || (incoming.kind == "message" && incoming.role == "user")
    }

    public static func mergeRefreshedWindow(
        existing: [TranscriptEntry],
        fresh: [TranscriptEntry],
        existingNextBeforeSeq: Double?,
        freshNextBeforeSeq: Double?,
        fetchStartRevision: Int = Int.max,
        entryRevisions: [String: Int] = [:],
        removedRevisions: [String: Int] = [:],
        inFlightNonces: Set<String> = [],
        existingCursorAuthoritative: Bool = true
    ) -> (entries: [TranscriptEntry], nextBeforeSeq: Double?) {
        let filteredFresh = fresh.filter { (removedRevisions[$0.id] ?? 0) <= fetchStartRevision }
        let existingLocal = existing.filter { $0.id.hasPrefix("local-") || $0.localSendStatus != nil }
        let existingServer = existing.filter { !$0.id.hasPrefix("local-") && $0.localSendStatus == nil }
        let existingServerById = Dictionary(existingServer.map { ($0.id, $0) }, uniquingKeysWith: { _, latest in latest })

        let reconciledFresh = filteredFresh.map { item -> TranscriptEntry in
            if let current = existingServerById[item.id],
               (entryRevisions[item.id] ?? 0) > fetchStartRevision {
                if current.isStreaming && !item.isStreaming {
                    return item
                }
                return current
            }
            return item
        }

        let freshIds = Set(filteredFresh.map(\.id))
        let freshFirstSeq = filteredFresh.first?.seq
        let existingLastSeq = existingServer.last?.seq
        let overlaps = !filteredFresh.isEmpty && !existingServer.isEmpty && (
            existingServer.contains { freshIds.contains($0.id) }
                || (freshFirstSeq != nil && existingLastSeq != nil && existingLastSeq! >= freshFirstSeq!)
        )
        let olderPrefix: [TranscriptEntry] = overlaps
            ? existingServer.filter { !freshIds.contains($0.id) && (freshFirstSeq == nil || ($0.seq ?? -.infinity) < freshFirstSeq!) }
            : []
        let newerFromSse = existingServer.filter {
            !freshIds.contains($0.id) && (entryRevisions[$0.id] ?? 0) > fetchStartRevision
        }

        var mergedServerMap: [String: TranscriptEntry] = [:]
        var serverOrder: [String] = []
        for item in olderPrefix + reconciledFresh + newerFromSse {
            if mergedServerMap[item.id] == nil {
                serverOrder.append(item.id)
            }
            mergedServerMap[item.id] = item
        }
        let mergedServer = serverOrder.compactMap { mergedServerMap[$0] }.sorted { lhs, rhs in
            let ls = lhs.seq ?? .infinity
            let rs = rhs.seq ?? .infinity
            if ls != rs { return ls < rs }
            return lhs.timestampMs < rhs.timestampMs
        }

        let serverNonces = Set(mergedServer.compactMap { $0.clientNonce?.isEmpty == false ? $0.clientNonce : nil })
        let serverCallIds = Set(mergedServer.compactMap { item -> String? in
            let cid = item.voiceCallReceipt?.callId ?? item.call?.callId
            return (cid?.isEmpty == false) ? cid : nil
        })
        let preservedLocal = existingLocal.filter { local in
            let isLive = local.localSendStatus != nil
                || (entryRevisions[local.id] ?? 0) > fetchStartRevision
                || ((local.clientNonce?.isEmpty == false) && inFlightNonces.contains(local.clientNonce!))
            guard isLive else { return false }
            if local.id.hasPrefix("local-call-") {
                let nonceUnreconciled = (local.clientNonce?.isEmpty != false) || !serverNonces.contains(local.clientNonce!)
                let localCallId = local.voiceCallReceipt?.callId ?? local.call?.callId
                let callUnreconciled = (localCallId?.isEmpty != false) || !serverCallIds.contains(localCallId!)
                return nonceUnreconciled && callUnreconciled
            }
            if local.id.hasPrefix("local-") || local.localSendStatus != nil {
                return !mergedServer.contains {
                    Self.shouldReconcileOptimisticEntry(local: local, incoming: $0)
                }
            }
            let nonceUnreconciled = (local.clientNonce?.isEmpty != false) || !serverNonces.contains(local.clientNonce!)
            return nonceUnreconciled
        }

        var finalMap: [String: TranscriptEntry] = [:]
        var finalOrder: [String] = []
        for item in mergedServer + preservedLocal {
            if finalMap[item.id] == nil {
                finalOrder.append(item.id)
            }
            finalMap[item.id] = item
        }
        let finalEntries = finalOrder.compactMap { finalMap[$0] }.sorted { lhs, rhs in
            let ls = lhs.seq ?? .infinity
            let rs = rhs.seq ?? .infinity
            if ls != rs { return ls < rs }
            return lhs.timestampMs < rhs.timestampMs
        }
        let resolvedNextBefore: Double? = olderPrefix.isEmpty
            ? freshNextBeforeSeq
            : (existingNextBeforeSeq ?? (existingCursorAuthoritative ? nil : freshNextBeforeSeq))
        return (finalEntries, resolvedNextBefore)
    }

    public func refreshTailOnResume(allowRetry: Bool = true, retryAttempt: Int = 0) async {
        guard !isLoadingInitial else { return }
        do {
            let fetchStartRevision = transcriptRevision
            let page = try await http.openAgentWindowed(id: agentId, limit: 80)
            guard !page.entries.isEmpty else { return }
            flushPendingStreamBuffersNow()
            let existingCursorAuthoritative = hasLoadedServerWindow && nextBeforeSeq == nil
            let merged = Self.mergeRefreshedWindow(
                existing: entries,
                fresh: page.entries,
                existingNextBeforeSeq: nextBeforeSeq,
                freshNextBeforeSeq: page.nextBeforeSeq,
                fetchStartRevision: fetchStartRevision,
                entryRevisions: entryRevisions,
                removedRevisions: removedRevisions,
                inFlightNonces: inFlightSendNonces,
                existingCursorAuthoritative: existingCursorAuthoritative
            )
            nextBeforeSeq = merged.nextBeforeSeq
            windowReachesBoundary = merged.nextBeforeSeq == nil ? true : page.windowReachesBoundary
            hasLoadedServerWindow = true
            applyTranscriptList(merged.entries, replace: true)
            let cleanTail = entries.filter { $0.localSendStatus == nil }
            session.updateTranscriptTailCache(agentId: agentId, entries: cleanTail)
            let readWatermarkMs = max(Date().timeIntervalSince1970 * 1000, cleanTail.last?.timestampMs ?? 0)
            session.home.markAgentReadLocally(id: agentId, nowMs: readWatermarkMs)
            try? await http.markAgentViewed(id: agentId)
            try? await http.markAgentRead(id: agentId)
            if !hostId.isEmpty {
                try? await store.saveTail(cleanTail, hostId: hostId, agentId: agentId)
            }
        } catch {
            if allowRetry {
                scheduleInitialLoadRetry(attempt: retryAttempt)
            }
        }
    }

    public func loadOlderPage() async {
        guard !windowReachesBoundary, !isLoadingOlder, var cursorBeforeSeq = nextBeforeSeq else { return }
        isLoadingOlder = true
        olderLoadError = nil
        defer { isLoadingOlder = false }
        do {
            var accumulated: [TranscriptEntry] = []
            var knownIds = Set(entries.map(\.id))
            var finalNextBeforeSeq: Double? = cursorBeforeSeq
            var finalBoundary = false
            let maxEmptyHops = 5
            var hops = 0
            while hops < maxEmptyHops {
                hops += 1
                let page = try await http.getAgentTranscriptWindow(id: agentId, beforeSeq: cursorBeforeSeq, limit: 80)
                let candidateNext: Double? = {
                    guard let n = page.nextBeforeSeq, n < cursorBeforeSeq else { return nil }
                    return n
                }()
                finalNextBeforeSeq = candidateNext
                finalBoundary = candidateNext == nil ? true : page.windowReachesBoundary
                accumulated.append(contentsOf: page.entries)
                let addedVisible = page.entries.contains { entry in
                    guard !knownIds.contains(entry.id) else { return false }
                    knownIds.insert(entry.id)
                    return TranscriptNormaliser.isVisibleInChat(entry)
                }
                if addedVisible || candidateNext == nil || page.entries.isEmpty {
                    break
                }
                cursorBeforeSeq = candidateNext!
            }
            nextBeforeSeq = finalNextBeforeSeq
            windowReachesBoundary = finalBoundary
            olderLoadError = nil
            prependOlder(accumulated)
            let prewarmTexts = accumulated.compactMap { e in
                (!e.isStreaming && e.role != "user") ? e.content : nil
            }
            if !prewarmTexts.isEmpty {
                Task.detached(priority: .utility) {
                    MarkdownBlockParser.prewarmBlocks(for: prewarmTexts)
                }
            }
        } catch is CancellationError {
            // Leave existing cursor and error state untouched on cancellation.
        } catch {
            olderLoadError = error.localizedDescription.isEmpty ? "load_older_failed" : error.localizedDescription
        }
    }

    // MARK: - Sending & Outbox

    public func sendMessage() async {
        guard canSend else { return }
        let rawText = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        var finalPrompt = rawText
        if let quote {
            let quotedLines = quote.excerpt.split(separator: "\n").map { "> \($0)" }.joined(separator: "\n")
            if !quotedLines.isEmpty {
                finalPrompt = rawText.isEmpty ? quotedLines : "\(quotedLines)\n\n\(rawText)"
            }
        }

        let nonce = UUID().uuidString.lowercased()
        let attPaths = attachments.compactMap(\.committedPath)
        let attNames = attachments.map(\.name)
        let attRefs = attachments.map {
            AttachmentRef(
                kind: TranscriptNormaliser.inferAttachmentKind(mime: $0.mimeType, filename: $0.name),
                path: $0.committedPath,
                name: $0.name,
                mimeType: $0.mimeType,
                sizeBytes: $0.sizeBytes
            )
        }

        let optimistic = TranscriptEntry(
            id: "local-\(nonce)",
            kind: "message",
            timestampMs: Date().timeIntervalSince1970 * 1000,
            role: "user",
            content: finalPrompt,
            clientNonce: nonce,
            replyTo: quote?.entryId,
            attachments: attRefs,
            localSendStatus: .sending
        )
        if !finalPrompt.isEmpty {
            session.recordUserTaskHint(agentId: agentId, rawUserText: finalPrompt)
        }
        entries.append(optimistic)
        recordEntryRevision(optimistic.id)
        explicitManualUnreadEntryId = nil
        lastViewedAtOnOpen = 0
        firstNewEntryId = nil
        session.home.markAgentReadLocally(id: agentId, nowMs: optimistic.timestampMs)

        // Reset composer immediately (keep keyboard open per UX_SPEC §4.4)
        let prevQuote = quote
        let sentAttachmentIds = attachments.map(\.id)
        composerText = ""
        quote = nil
        attachments = []
        for id in sentAttachmentIds {
            cleanupAttachmentResources(id: id)
        }
        dismissGhostCompletion(rememberDraft: false)
        suggestionBusyRetryTask?.cancel()
        suggestionDebounceTask?.cancel()
        suggestionRequestSeq += 1
        inFlightSuggestionKey = nil
        dismissedSuggestionKey = nil
        isSuggestionsDismissed = false
        isSuggestionsLoading = false
        suggestions = suggestions.filter { $0.kind == "phrase" || $0.kind == "quick_phrase" }
        if !hostId.isEmpty {
            await store.deleteDraft(hostId: hostId, agentId: agentId)
            await session.home.refreshDraftIndicator(for: agentId)
        }
        remoteDraftSyncTask?.cancel()
        Task { [http, agentId] in
            try? await http.clearAgentDraft(agentId: agentId)
        }

        let task = Task { @MainActor [weak self] in
            guard let self else { return }
            self.inFlightSendNonces.insert(nonce)
            defer {
                self.inFlightSendNonces.remove(nonce)
                self.sendTasks.removeValue(forKey: nonce)
            }
            do {
                let result = try await self.http.sendPromptWithResult(
                    agentId: self.agentId,
                    clientNonce: nonce,
                    prompt: finalPrompt,
                    attachmentPaths: attPaths,
                    attachmentNames: attNames,
                    replyTo: prevQuote?.entryId
                )
                for entry in result.entries {
                    self.upsertTranscriptEntry(entry)
                }
                if self.entries.contains(where: { $0.id == optimistic.id }) {
                    self.recordEntryRevision(optimistic.id)
                }
            } catch is CancellationError {
                return
            } catch {
                // Persist in failed-send outbox (§9.3)
                let isPerm = (error as? RokBotError)?.isPermanentSendFailure ?? false
                let outbox = OutboxItem(
                    agentId: self.agentId,
                    clientNonce: nonce,
                    prompt: finalPrompt,
                    attachmentPaths: attPaths,
                    attachmentNames: attNames,
                    replyTo: prevQuote?.entryId,
                    attempts: 1,
                    nextAttemptAtMs: Date().timeIntervalSince1970 * 1000 + 2000,
                    lastError: error.localizedDescription,
                    isPermanentFailure: isPerm
                )
                await self.session.enqueueOutbox(outbox)
                self.outboxEntries.append(outbox)
                if let idx = self.entries.firstIndex(where: { $0.id == optimistic.id }) {
                    self.entries[idx].localSendStatus = .failed
                    self.entries[idx].localSendError = error.localizedDescription
                }
                self.recordEntryRevision(optimistic.id)
            }
        }
        sendTasks[nonce] = task
        await task.value
    }

    public func isQueuedEntry(_ entry: TranscriptEntry) -> Bool {
        if entry.isQueued { return true }
        if entry.localSendStatus == .sending && isRunning { return true }
        return false
    }

    public var queuedDividerEntryId: String? {
        cachedQueuedDividerEntryId
    }

    public func retryFailedEntry(_ entry: TranscriptEntry) async {
        guard let nonce = entry.clientNonce else { return }
        if let idx = entries.firstIndex(where: { $0.id == entry.id }) {
            entries[idx].localSendStatus = .sending
            entries[idx].localSendError = nil
        }
        if !hostId.isEmpty {
            let list = await store.loadOutbox(hostId: hostId)
            if let match = list.first(where: { $0.clientNonce == nonce }) {
                await session.retryOutboxItem(id: match.id)
                outboxEntries = (await store.loadOutbox(hostId: hostId)).filter { $0.agentId == agentId }
                if !outboxEntries.contains(where: { $0.clientNonce == nonce }) {
                    entries.removeAll { $0.id == entry.id }
                } else if let updated = outboxEntries.first(where: { $0.clientNonce == nonce }),
                          let idx = entries.firstIndex(where: { $0.id == entry.id }) {
                    entries[idx].localSendStatus = .failed
                    entries[idx].localSendError = updated.lastError
                }
            }
        }
    }

    public func retryAllFailedEntries() async {
        let failed = entries.filter { $0.localSendStatus == .failed }
        for entry in failed {
            await retryFailedEntry(entry)
        }
    }

    public func cancelFailedEntry(_ entry: TranscriptEntry) async {
        if let nonce = entry.clientNonce {
            sendTasks[nonce]?.cancel()
            sendTasks.removeValue(forKey: nonce)
        }
        await discardFailedEntry(entry)
    }

    public func cancelSendingEntry(_ entry: TranscriptEntry) async {
        await cancelFailedEntry(entry)
    }

    public func discardFailedEntry(_ entry: TranscriptEntry) async {
        entries.removeAll { $0.id == entry.id }
        guard let nonce = entry.clientNonce else { return }
        outboxEntries.removeAll { $0.clientNonce == nonce }
        guard !hostId.isEmpty else { return }
        let list = await store.loadOutbox(hostId: hostId)
        for item in list where item.clientNonce == nonce {
            await session.discardOutboxItem(id: item.id)
        }
    }

    public func clearDraft() async {
        composerText = ""
        quote = nil
        let ids = Set(attachments.map(\.id)).union(uploadTasks.keys)
        for id in ids {
            cleanupAttachmentResources(id: id)
        }
        uploadTasks.removeAll()
        attachments = []
        ghostCompletion = nil
        if !hostId.isEmpty {
            await store.deleteDraft(hostId: hostId, agentId: agentId)
            await session.home.refreshDraftIndicator(for: agentId)
        }
        remoteDraftSyncTask?.cancel()
        try? await http.clearAgentDraft(agentId: agentId)
    }

    public func stopRun() async {
        try? await http.interruptAgentRun(id: agentId)
        isRunning = false
    }

    public func skipActiveStep() async {
        try? await http.cancelActiveTool(agentId: agentId)
    }

    public func startFreshConversation() async {
        try? await http.startFreshConversation(id: agentId)
        streamFlushTask?.cancel()
        streamFlushTask = nil
        pendingReasoningDeltas.removeAll()
        pendingReasoningOrder.removeAll()
        pendingStreamingEntries.removeAll()
        streamFlushPacer.reset()
        entries.removeAll()
        if !hostId.isEmpty {
            await store.deleteTail(hostId: hostId, agentId: agentId)
        }
    }

    // MARK: - Attachments (512 KiB chunked upload)

    public static let maxAttachments = 20

    public func addAttachment(data: Data, filename: String, mimeType: String) {
        if attachments.count >= Self.maxAttachments {
            session.showToast(L10n.t("最多可添加 \(Self.maxAttachments) 个附件", "Maximum \(Self.maxAttachments) attachments"))
            return
        }
        let safeName = RokBotHTTPClient.sanitizeFilename(filename)
        do {
            try RokBotHTTPClient.validateUploadSize(filename: safeName, byteCount: data.count)
        } catch {
            session.showToast(error.localizedDescription)
            return
        }

        let tempURL = FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString)-\(safeName)")
        let writeTask = Task.detached(priority: .userInitiated) {
            try data.write(to: tempURL, options: .atomic)
        }

        let id = UUID().uuidString
        let uploadId = UUID().uuidString
        attachmentResourceBox.trackTempURL(tempURL, for: id)
        let item = ComposerAttachment(
            id: id,
            localPath: tempURL.path,
            name: safeName,
            mimeType: mimeType,
            sizeBytes: data.count,
            uploadId: uploadId,
            progress: 0.0,
            committedPath: nil,
            error: nil
        )
        attachments.append(item)
        scheduleDraftSave()

        let ownerRef = WeakChatRef(self)
        let agentId = self.agentId
        let http = self.http
        let task = Task { [weak self, box = attachmentResourceBox] in
            defer {
                box.removeTask(for: id)
                Task { @MainActor [weak self] in
                    self?.uploadTasks.removeValue(forKey: id)
                }
            }
            do {
                try await writeTask.value
            } catch {
                box.cleanup(id: id)
                await MainActor.run {
                    if let idx = self?.attachments.firstIndex(where: { $0.id == id }) {
                        self?.attachments[idx].error = L10n.t("本地文件不可用", "Local file unavailable")
                    }
                }
                return
            }
            guard !Task.isCancelled, self != nil else {
                box.cleanup(id: id)
                return
            }
            await Self.performUpload(
                ownerRef: ownerRef,
                agentId: agentId,
                http: http,
                box: box,
                id: id,
                uploadId: uploadId,
                safeName: safeName,
                fileURL: tempURL
            )
        }
        attachmentResourceBox.trackTask(task, for: id)
        uploadTasks[id] = task
    }

    package nonisolated static func isInsideTemporaryDirectory(_ url: URL) -> Bool {
        guard url.isFileURL else { return false }
        let tempRoot = FileManager.default.temporaryDirectory
            .resolvingSymlinksInPath()
            .standardizedFileURL
            .path
        let resolvedPath = url
            .resolvingSymlinksInPath()
            .standardizedFileURL
            .path
        let prefix = tempRoot.hasSuffix("/") ? tempRoot : tempRoot + "/"
        return resolvedPath.hasPrefix(prefix)
    }

    /// Streams an attachment directly from a disk file URL without loading the full file into RAM.
    public func addAttachment(
        fileURL: URL,
        filename: String,
        mimeType: String,
        copyToTemp: Bool = true,
        securityScoped: Bool = false
    ) {
        if attachments.count >= Self.maxAttachments {
            if !copyToTemp && Self.isInsideTemporaryDirectory(fileURL) {
                try? FileManager.default.removeItem(at: fileURL)
            }
            session.showToast(L10n.t("最多可添加 \(Self.maxAttachments) 个附件", "Maximum \(Self.maxAttachments) attachments"))
            return
        }
        let safeName = RokBotHTTPClient.sanitizeFilename(filename)
        let targetURL = copyToTemp
            ? FileManager.default.temporaryDirectory.appendingPathComponent("\(UUID().uuidString)-\(safeName)")
            : fileURL
        let accessedSecurityScope = securityScoped ? fileURL.startAccessingSecurityScopedResource() : false
        let shouldTrackTemp = copyToTemp || Self.isInsideTemporaryDirectory(targetURL)

        let id = UUID().uuidString
        let uploadId = UUID().uuidString
        if shouldTrackTemp {
            attachmentResourceBox.trackTempURL(targetURL, for: id)
        }
        if !copyToTemp && accessedSecurityScope {
            attachmentResourceBox.trackSecurityScopedURL(fileURL, for: id)
        }

        let box = attachmentResourceBox
        let prepTask = Task.detached(priority: .userInitiated) { () throws -> Int64 in
            defer {
                if accessedSecurityScope && copyToTemp {
                    fileURL.stopAccessingSecurityScopedResource()
                }
            }
            if Task.isCancelled || box.isCleanedUp(id: id) {
                throw CancellationError()
            }
            var coordinatedSize: Int64?
            var coordinationError: NSError?
            var innerError: Error?
            let coordinator = NSFileCoordinator(filePresenter: nil)
            coordinator.coordinate(readingItemAt: fileURL, options: [], error: &coordinationError) { readURL in
                do {
                    if Task.isCancelled || box.isCleanedUp(id: id) {
                        throw CancellationError()
                    }
                    guard let attrs = try? FileManager.default.attributesOfItem(atPath: readURL.path),
                          let sizeNum = attrs[.size] as? NSNumber else {
                        throw CocoaError(.fileNoSuchFile)
                    }
                    let sizeInt64 = sizeNum.int64Value
                    try RokBotHTTPClient.validateUploadSize(filename: safeName, byteCount: sizeInt64)
                    if copyToTemp {
                        try FileManager.default.copyItem(at: readURL, to: targetURL)
                        if Task.isCancelled || box.isCleanedUp(id: id) {
                            try? FileManager.default.removeItem(at: targetURL)
                            throw CancellationError()
                        }
                    }
                    coordinatedSize = sizeInt64
                } catch {
                    innerError = error
                }
            }
            if let innerError { throw innerError }
            if let coordinationError { throw coordinationError }
            if Task.isCancelled || box.isCleanedUp(id: id) {
                if shouldTrackTemp {
                    try? FileManager.default.removeItem(at: targetURL)
                }
                throw CancellationError()
            }
            guard let sizeInt64 = coordinatedSize else {
                throw CocoaError(.fileNoSuchFile)
            }
            return sizeInt64
        }

        let item = ComposerAttachment(
            id: id,
            localPath: targetURL.path,
            name: safeName,
            mimeType: mimeType,
            sizeBytes: 0,
            uploadId: uploadId,
            progress: 0.0,
            committedPath: nil,
            error: nil
        )
        attachments.append(item)
        scheduleDraftSave()

        let task = Task { [weak self, box] in
            defer {
                box.removeTask(for: id)
                Task { @MainActor [weak self] in
                    self?.uploadTasks.removeValue(forKey: id)
                }
            }
            let sizeInt64: Int64
            do {
                sizeInt64 = try await withTaskCancellationHandler {
                    try await prepTask.value
                } onCancel: {
                    prepTask.cancel()
                }
            } catch is CancellationError {
                box.cleanup(id: id)
                if shouldTrackTemp {
                    try? FileManager.default.removeItem(at: targetURL)
                }
                return
            } catch let error as RokBotError {
                box.cleanup(id: id)
                if shouldTrackTemp {
                    try? FileManager.default.removeItem(at: targetURL)
                }
                await MainActor.run {
                    self?.attachments.removeAll { $0.id == id }
                    self?.scheduleDraftSave()
                    self?.session.showToast(error.localizedDescription)
                }
                return
            } catch {
                box.cleanup(id: id)
                if shouldTrackTemp {
                    try? FileManager.default.removeItem(at: targetURL)
                }
                await MainActor.run {
                    if let idx = self?.attachments.firstIndex(where: { $0.id == id }) {
                        self?.attachments[idx].error = L10n.t("本地文件不可用", "Local file unavailable")
                    }
                    self?.session.showToast(L10n.t("本地文件不可用", "Local file unavailable"))
                }
                return
            }
            let uploadParams: (ownerRef: WeakChatRef, agentId: String, http: RokBotHTTPClient)? = {
                guard !Task.isCancelled, !box.isCleanedUp(id: id), let strongSelf = self else {
                    box.cleanup(id: id)
                    if shouldTrackTemp {
                        try? FileManager.default.removeItem(at: targetURL)
                    }
                    return nil
                }
                guard let idx = strongSelf.attachments.firstIndex(where: { $0.id == id }) else {
                    strongSelf.cleanupAttachmentResources(id: id)
                    if shouldTrackTemp {
                        try? FileManager.default.removeItem(at: targetURL)
                    }
                    return nil
                }
                strongSelf.attachments[idx].sizeBytes = Int(clamping: sizeInt64)
                strongSelf.scheduleDraftSave()
                return (WeakChatRef(strongSelf), strongSelf.agentId, strongSelf.http)
            }()
            guard let uploadParams else { return }
            await Self.performUpload(
                ownerRef: uploadParams.ownerRef,
                agentId: uploadParams.agentId,
                http: uploadParams.http,
                box: box,
                id: id,
                uploadId: uploadId,
                safeName: safeName,
                fileURL: targetURL
            )
        }
        attachmentResourceBox.trackTask(task, for: id)
        uploadTasks[id] = task
    }

    public func retryAttachment(id: String) {
        guard let idx = attachments.firstIndex(where: { $0.id == id }) else { return }
        let att = attachments[idx]
        guard !att.isUploaded else { return }
        let fileURL = URL(fileURLWithPath: att.localPath)
        guard FileManager.default.fileExists(atPath: fileURL.path) else {
            attachments[idx].error = L10n.t("本地文件不可用", "Local file unavailable")
            return
        }
        uploadTasks[id]?.cancel()
        let newUploadId = UUID().uuidString
        attachments[idx].uploadId = newUploadId
        attachments[idx].error = nil
        attachments[idx].progress = 0.0
        let safeName = att.name
        let ownerRef = WeakChatRef(self)
        let agentId = self.agentId
        let http = self.http
        let task = Task { [weak self, box = attachmentResourceBox] in
            defer {
                box.removeTask(for: id)
                Task { @MainActor [weak self] in
                    self?.uploadTasks.removeValue(forKey: id)
                }
            }
            guard self != nil else { return }
            await Self.performUpload(
                ownerRef: ownerRef,
                agentId: agentId,
                http: http,
                box: box,
                id: id,
                uploadId: newUploadId,
                safeName: safeName,
                fileURL: fileURL
            )
        }
        attachmentResourceBox.trackTask(task, for: id)
        uploadTasks[id] = task
    }

    @MainActor
    private final class WeakChatRef {
        weak var value: ChatViewModel?
        init(_ value: ChatViewModel) { self.value = value }
    }

    private static func performUpload(
        ownerRef: WeakChatRef,
        agentId: String,
        http: RokBotHTTPClient,
        box: AttachmentResourceCleanupBox,
        id: String,
        uploadId: String,
        safeName: String,
        fileURL: URL
    ) async {
        defer {
            box.removeTask(for: id)
            ownerRef.value?.uploadTasks.removeValue(forKey: id)
        }
        do {
            let committed = try await http.uploadAttachmentChunked(
                agentId: agentId,
                uploadId: uploadId,
                filename: safeName,
                fileURL: fileURL
            ) { progress in
                await MainActor.run {
                    guard let vm = ownerRef.value else { return }
                    if let idx = vm.attachments.firstIndex(where: { $0.id == id }) {
                        vm.attachments[idx].progress = progress
                    }
                }
            }
            guard let vm = ownerRef.value else {
                box.cleanup(id: id)
                return
            }
            if let idx = vm.attachments.firstIndex(where: { $0.id == id }) {
                vm.attachments[idx].committedPath = committed
                vm.attachments[idx].progress = 1.0
                vm.attachments[idx].error = nil
            }
            box.releaseSecurityScope(for: id)
            vm.scheduleDraftSave()
        } catch is CancellationError {
            return
        } catch {
            guard let vm = ownerRef.value else {
                box.cleanup(id: id)
                return
            }
            if let idx = vm.attachments.firstIndex(where: { $0.id == id }) {
                vm.attachments[idx].error = error.localizedDescription
            }
            vm.session.showToast(error.localizedDescription)
        }
    }

    private func cleanupAttachmentResources(id: String) {
        uploadTasks[id]?.cancel()
        uploadTasks.removeValue(forKey: id)
        attachmentResourceBox.cleanup(id: id)
    }

    public func removeAttachment(id: String) {
        if let existing = attachments.first(where: { $0.id == id }) {
            let localURL = URL(fileURLWithPath: existing.localPath)
            if Self.isInsideTemporaryDirectory(localURL) {
                try? FileManager.default.removeItem(at: localURL)
            }
        }
        cleanupAttachmentResources(id: id)
        attachments.removeAll { $0.id == id }
        scheduleDraftSave()
    }

    // MARK: - Approvals, Forms & Feedback

    @discardableResult
    public func resolveApproval(_ entry: TranscriptEntry, decision: String) async -> Bool {
        guard let apr = entry.approval else { return false }
        guard !resolvingApprovalIds.contains(entry.id) else { return false }
        resolvingApprovalIds.insert(entry.id)
        approvalErrorByEntryId.removeValue(forKey: entry.id)
        defer { resolvingApprovalIds.remove(entry.id) }
        do {
            try await http.resolveApproval(
                agentId: agentId,
                entryId: entry.id,
                approvalType: apr.approvalType,
                decision: decision,
                requestId: apr.requestId
            )
            if let idx = entries.firstIndex(where: { $0.id == entry.id }) {
                switch decision {
                case "deny": entries[idx].approval?.status = .denied
                case "always": entries[idx].approval?.status = .alwaysAllowed
                default: entries[idx].approval?.status = .approved
                }
            }
            return true
        } catch {
            approvalErrorByEntryId[entry.id] = error.localizedDescription
            session.showToast(error.localizedDescription)
            return false
        }
    }

    public func expireApproval(entryId: String) {
        guard let idx = entries.firstIndex(where: { $0.id == entryId }),
              entries[idx].approval?.status == .pending else { return }
        entries[idx].approval?.status = .expired
    }

    public func resolveAllApprovals(_ targetEntries: [TranscriptEntry], decision: String) async {
        for entry in targetEntries where entry.approval?.status == .pending {
            _ = await resolveApproval(entry, decision: decision)
        }
    }

    @discardableResult
    public func submitSecret(_ entry: TranscriptEntry, value: String) async -> Bool {
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, !resolvingApprovalIds.contains(entry.id) else { return false }
        resolvingApprovalIds.insert(entry.id)
        approvalErrorByEntryId.removeValue(forKey: entry.id)
        defer { resolvingApprovalIds.remove(entry.id) }
        do {
            try await http.submitSecret(agentId: agentId, entryId: entry.id, value: trimmed)
            if let idx = entries.firstIndex(where: { $0.id == entry.id }) {
                entries[idx].approval?.status = .approved
            }
            return true
        } catch {
            approvalErrorByEntryId[entry.id] = error.localizedDescription
            session.showToast(error.localizedDescription)
            return false
        }
    }

    @discardableResult
    public func acceptRoutineSuggestion(_ entry: TranscriptEntry) async -> Bool {
        guard let suggestion = entry.routineSuggestion, !suggestion.accepted, !suggestion.dismissed else { return false }
        do {
            _ = try await http.createAgentAutomation(
                id: agentId,
                name: suggestion.name,
                prompt: suggestion.prompt,
                cron: suggestion.cron,
                triggerType: suggestion.triggerType,
                enabled: true
            )
            if let idx = entries.firstIndex(where: { $0.id == entry.id }) {
                entries[idx].routineSuggestion?.accepted = true
            }
            session.showToast(L10n.t("已创建例行任务", "Routine created"))
            return true
        } catch {
            session.showToast(error.localizedDescription)
            return false
        }
    }

    @discardableResult
    public func dismissRoutineSuggestion(_ entry: TranscriptEntry) async -> Bool {
        if let idx = entries.firstIndex(where: { $0.id == entry.id }) {
            entries[idx].routineSuggestion?.dismissed = true
        }
        try? await http.dismissWidget(agentId: agentId, entryId: entry.id)
        return true
    }

    @discardableResult
    public func respondWidget(_ entry: TranscriptEntry, value: String) async -> Bool {
        formErrorByEntryId.removeValue(forKey: entry.id)
        do {
            try await http.respondToWidget(agentId: agentId, entryId: entry.id, value: .string(value))
            if let idx = entries.firstIndex(where: { $0.id == entry.id }) {
                entries[idx].form?.resolved = true
                entries[idx].form?.valueText = value
            }
            formDrafts.removeValue(forKey: entry.id)
            return true
        } catch {
            formErrorByEntryId[entry.id] = error.localizedDescription
            session.showToast(error.localizedDescription)
            return false
        }
    }

    @discardableResult
    public func dismissWidget(_ entry: TranscriptEntry) async -> Bool {
        formErrorByEntryId.removeValue(forKey: entry.id)
        do {
            try await http.dismissWidget(agentId: agentId, entryId: entry.id)
            if let idx = entries.firstIndex(where: { $0.id == entry.id }) {
                entries[idx].form?.resolved = true
                entries[idx].form?.dismissed = true
            }
            formDrafts.removeValue(forKey: entry.id)
            return true
        } catch {
            formErrorByEntryId[entry.id] = error.localizedDescription
            session.showToast(error.localizedDescription)
            return false
        }
    }

    @discardableResult
    public func submitForm(_ entry: TranscriptEntry, values: [String: String]) async -> Bool {
        formErrorByEntryId.removeValue(forKey: entry.id)
        let jsonValues = values.mapValues(JSONValue.string)
        do {
            try await http.submitUserForm(agentId: agentId, entryId: entry.id, values: jsonValues)
            if let idx = entries.firstIndex(where: { $0.id == entry.id }) {
                entries[idx].form?.resolved = true
                let summary = values.values.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }.joined(separator: " · ")
                if !summary.isEmpty {
                    entries[idx].form?.valueText = summary
                }
            }
            formDrafts.removeValue(forKey: entry.id)
            return true
        } catch {
            formErrorByEntryId[entry.id] = error.localizedDescription
            session.showToast(error.localizedDescription)
            return false
        }
    }

    public func vote(_ entry: TranscriptEntry, up: Bool) async {
        try? await http.voteFeedback(agentId: agentId, entryId: entry.id, vote: up ? "up" : "down")
        session.showToast(up ? L10n.t("已赞", "Liked") : L10n.t("已反馈", "Feedback sent"))
    }

    // MARK: - Reactions (optimistic, reconciled by SSE `transcript` `updated`)

    /// Identity used to mark "my" reaction inside `reactions[emoji]`.
    public var myReactorId: String {
        session.hostProfile?.user?.id ?? session.hostProfile?.user?.username ?? session.hostProfile?.deviceId ?? "me"
    }

    public func entry(withId id: String) -> TranscriptEntry? {
        entriesById[id]
    }

    /// Toggles `emoji` on the entry immediately, then confirms with the Host.
    /// On failure the previous reactions are restored and a toast is shown.
    public func toggleReaction(entryId: String, emoji: String) async {
        guard let idx = entries.firstIndex(where: { $0.id == entryId }) else { return }
        let before = entries[idx]
        guard before.localSendStatus == nil else { return }
        entries[idx] = before.togglingReaction(emoji, reactor: myReactorId)
        do {
            try await http.reactToMessage(agentId: agentId, entryId: entryId, emoji: emoji)
        } catch {
            if let again = entries.firstIndex(where: { $0.id == entryId }) {
                entries[again].reactions = before.reactions
            }
            session.showToast(error.localizedDescription)
        }
    }

    // MARK: - Quote, Multi-Select & Delete (§4.5, §4.7)

    public func quoteEntry(_ entry: TranscriptEntry) {
        guard TranscriptNormaliser.isDeletable(entry) else { return }
        let raw = entry.content?.trimmingCharacters(in: .whitespacesAndNewlines)
        let fallback = entry.attachments.first?.name ?? L10n.t("[附件]", "[Attachment]")
        let excerpt = (raw?.isEmpty == false ? raw! : fallback)
        quote = DraftQuote(entryId: entry.id, excerpt: String(excerpt.prefix(160)))
        scheduleDraftSave()
    }

    public func clearQuote() {
        quote = nil
        scheduleDraftSave()
    }

    public func enterMultiSelect(initialId: String? = nil) {
        isMultiSelectMode = true
        selectedIds.removeAll()
        if let initialId {
            selectedIds.insert(initialId)
        }
    }

    public func exitMultiSelect() {
        isMultiSelectMode = false
        selectedIds.removeAll()
    }

    public func toggleSelect(_ entry: TranscriptEntry) {
        guard TranscriptNormaliser.isDeletable(entry) else { return }
        if selectedIds.contains(entry.id) {
            selectedIds.remove(entry.id)
        } else {
            if selectedIds.count >= 500 {
                session.showToast(L10n.t("单次最多选择 500 条消息", "Maximum 500 messages per delete"))
                return
            }
            selectedIds.insert(entry.id)
        }
    }

    public func selectAllDeletable() {
        let ids = visibleEntries.filter { TranscriptNormaliser.isDeletable($0) }.prefix(500).map(\.id)
        selectedIds = Set(ids)
    }

    public func deleteSelectedMessages() async {
        let idsToDelete = Array(selectedIds)
        guard !idsToDelete.isEmpty else { return }
        let localOnlyIds = Set(entries.filter { $0.localSendStatus != nil && selectedIds.contains($0.id) }.map(\.id))
        let remoteIds = idsToDelete.filter { !localOnlyIds.contains($0) }

        let backup = entries
        let deleteSet = Set(selectedIds)
        entries.removeAll { deleteSet.contains($0.id) }
        recordRemovedRevisions(deleteSet)
        exitMultiSelect()

        for id in localOnlyIds {
            if let entry = backup.first(where: { $0.id == id }) {
                await discardFailedEntry(entry)
            }
        }

        if !remoteIds.isEmpty {
            do {
                _ = try await http.deleteMessages(agentId: agentId, ids: remoteIds)
                if !hostId.isEmpty {
                    try? await store.saveTail(entries.filter { $0.localSendStatus == nil }, hostId: hostId, agentId: agentId)
                }
            } catch {
                let currentIds = Set(entries.map(\.id))
                let missing = backup.filter { deleteSet.contains($0.id) && !currentIds.contains($0.id) }
                for item in missing.reversed() {
                    if let idx = backup.firstIndex(where: { $0.id == item.id }),
                       let next = backup[(idx + 1)...].first(where: { candidate in
                           entries.contains(where: { $0.id == candidate.id })
                       }),
                       let insertAt = entries.firstIndex(where: { $0.id == next.id }) {
                        entries.insert(item, at: insertAt)
                    } else {
                        entries.append(item)
                    }
                }
                for item in missing {
                    recordEntryRevision(item.id)
                }
                session.showToast(error.localizedDescription)
            }
        }
    }

    public var selectedVisibleEntries: [TranscriptEntry] {
        visibleEntries.filter { selectedIds.contains($0.id) }
    }

    public func copySelectedMessagesText() -> String {
        let items = selectedVisibleEntries
        let text = items.compactMap { entry -> String? in
            let body = (entry.content ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !body.isEmpty { return body }
            if !entry.attachments.isEmpty {
                return entry.attachments.map { "[\($0.name)]" }.joined(separator: " ")
            }
            return nil
        }.joined(separator: "\n\n")
        return text
    }

    public func forwardSelectedMessages(to target: AgentSummary) async {
        let items = selectedVisibleEntries
        guard !items.isEmpty else { return }
        let combinedText = copySelectedMessagesText()
        let attPaths = items.flatMap { $0.attachments.compactMap(\.path) }
        let attNames = items.flatMap { $0.attachments.map(\.name) }
        guard !combinedText.isEmpty || !attPaths.isEmpty else { return }
        do {
            _ = try await http.sendPrompt(
                agentId: target.id,
                clientNonce: UUID().uuidString.lowercased(),
                prompt: combinedText,
                attachmentPaths: attPaths,
                attachmentNames: attNames
            )
            exitMultiSelect()
            session.showToast(L10n.t("已转发给 \(target.name)", "Forwarded to \(target.name)"))
        } catch {
            session.showToast(error.localizedDescription)
        }
    }

    public func markAsUnread(from entry: TranscriptEntry) async {
        explicitManualUnreadEntryId = entry.id
        firstNewEntryId = entry.id
        do {
            try await http.setAgentUnread(id: agentId, unread: true)
            session.showToast(L10n.t("已标为未读", "Marked as unread"))
        } catch {
            session.showToast(error.localizedDescription)
        }
    }

    // MARK: - Dictation, TTS & Search

    public func readAloud(_ text: String) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        isLoadingTTS = true
        defer { isLoadingTTS = false }
        let label = TranscriptNormaliser.stripMarkdownForPreview(trimmed)
        do {
            if let streamURL = try await http.createSpeechStreamURL(text: trimmed, agentId: agentId) {
                await audioHelper.playStreamURLAsync(streamURL, headers: [:], label: label)
            } else {
                let (data, _) = try await http.synthesizeSpeech(text: trimmed, agentId: agentId)
                try await audioHelper.playAudioDataAsync(data, label: label)
            }
        } catch {
            session.showToast(error.localizedDescription)
        }
    }

    public func pauseOrResumeReadAloud() {
        if audioHelper.isPlayingTTS {
            audioHelper.pauseTTS()
        } else if audioHelper.isTTSPaused {
            audioHelper.resumeTTS()
        }
    }

    public func stopReadAloud() {
        audioHelper.stopPlayback()
    }

    private func mergeDictationText(base: String, spoken: String) -> String {
        let trimmed = spoken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return base }
        let trimmedBase = base.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmedBase.isEmpty ? trimmed : "\(trimmedBase) \(trimmed)"
    }

    public func startDictationStreaming() {
        dictationBaseText = composerText
        lastPartialWavBytes = 0
        lastPartialTranscript = ""
        dictationStreamTask?.cancel()
        dictationStreamTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 1_200_000_000)
                guard !Task.isCancelled, let self, self.audioHelper.isRecording else { break }
                if self.audioHelper.isDictationPaused { continue }
                let minBytes = self.lastPartialWavBytes + 16_000
                guard let snapshot = await self.audioHelper.snapshotDictationWavBase64(minByteCount: minBytes) else { continue }
                guard !Task.isCancelled, self.audioHelper.isRecording else { break }
                if let text = try? await self.http.transcribeAudio(wavBase64: snapshot.base64) {
                    guard !Task.isCancelled, self.audioHelper.isRecording else { break }
                    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
                    if !trimmed.isEmpty {
                        self.lastPartialWavBytes = snapshot.byteCount
                        self.lastPartialTranscript = trimmed
                        self.composerText = self.mergeDictationText(base: self.dictationBaseText, spoken: trimmed)
                    }
                }
            }
        }
    }

    @discardableResult
    public func stopDictationAndTranscribe(autoSend: Bool = false) async -> String? {
        dictationStreamTask?.cancel()
        dictationStreamTask = nil
        let base = dictationBaseText
        let cachedBytes = lastPartialWavBytes
        let cachedText = lastPartialTranscript
        lastPartialWavBytes = 0
        lastPartialTranscript = ""
        let skipByteCount = cachedText.isEmpty ? nil : cachedBytes
        guard let stopped = await audioHelper.stopDictationWavBase64(skipBase64IfByteCountEquals: skipByteCount) else { return nil }
        if stopped.byteCount == cachedBytes && !cachedText.isEmpty {
            composerText = mergeDictationText(base: base, spoken: cachedText)
            if autoSend {
                await sendMessage()
            }
            return cachedText
        }
        guard let wavBase64 = stopped.base64 else { return nil }
        isTranscribingDictation = true
        defer { isTranscribingDictation = false }
        do {
            let text = try await http.transcribeAudio(wavBase64: wavBase64)
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                composerText = mergeDictationText(base: base, spoken: trimmed)
                if autoSend {
                    await sendMessage()
                }
            }
            return trimmed
        } catch {
            session.showToast(error.localizedDescription)
            return nil
        }
    }

    public func cancelDictation() {
        dictationStreamTask?.cancel()
        dictationStreamTask = nil
        let base = dictationBaseText
        lastPartialWavBytes = 0
        lastPartialTranscript = ""
        audioHelper.cancelDictationRecording()
        composerText = base
    }

    public func searchInChat() async {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else {
            searchHits = []
            searchResponse = nil
            return
        }
        if let resp = try? await http.searchConversation(agentId: agentId, query: q, limit: 50) {
            searchResponse = resp
            searchHits = resp.resolvedMatches.map { hit in
                SearchHit(
                    agentId: agentId,
                    entryId: hit.entryId.isEmpty ? nil : hit.entryId,
                    snippet: hit.snippet,
                    timestampMs: hit.effectiveTimestampMs,
                    timestamp: hit.effectiveTimestampMs,
                    role: hit.role,
                    seq: hit.seq,
                    agentName: hit.agentName,
                    matchStart: hit.matchStart,
                    matchEnd: hit.matchEnd
                )
            }
        } else {
            searchHits = []
            searchResponse = nil
        }
    }

    // MARK: - Edit, Regenerate, Branch, Link Preview & Voice Replay (Round 7)

    @discardableResult
    public func editMessage(entryId: String, content: String, rerun: Bool = true) async -> Bool {
        let trimmed = content.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        do {
            let res = try await http.editMessage(agentId: agentId, entryId: entryId, content: trimmed, rerun: rerun)
            if let updated = res.entry, let idx = entries.firstIndex(where: { $0.id == entryId }) {
                entries[idx] = updated
            } else if let idx = entries.firstIndex(where: { $0.id == entryId }) {
                entries[idx].content = trimmed
                entries[idx].editedAtMs = Date().timeIntervalSince1970 * 1000
            }
            if !res.branchedIds.isEmpty {
                let branchedSet = Set(res.branchedIds)
                for idx in entries.indices where branchedSet.contains(entries[idx].id) {
                    entries[idx].branched = true
                }
            }
            if rerun { isRunning = true }
            return res.ok
        } catch {
            session.showToast(error.localizedDescription)
            return false
        }
    }

    @discardableResult
    public func regenerateMessage(entryId: String? = nil) async -> Bool {
        do {
            let res = try await http.regenerateMessage(agentId: agentId, entryId: entryId)
            if !res.branchedIds.isEmpty {
                let branchedSet = Set(res.branchedIds)
                for idx in entries.indices where branchedSet.contains(entries[idx].id) {
                    entries[idx].branched = true
                }
            }
            if res.accepted { isRunning = true }
            return res.ok
        } catch {
            session.showToast(error.localizedDescription)
            return false
        }
    }

    @discardableResult
    public func branchConversation(toEntryId: String, name: String? = nil) async -> AgentSummary? {
        do {
            let res = try await http.branchConversation(agentId: agentId, toEntryId: toEntryId, name: name)
            if let newAgent = res.agent {
                session.home.upsertAgent(newAgent)
                session.showToast(L10n.t("已创建分支对话", "Conversation branched"))
            }
            return res.agent
        } catch {
            session.showToast(error.localizedDescription)
            return nil
        }
    }

    private func cacheLinkPreview(_ preview: LinkPreviewData, for url: String) {
        linkPreviewsByUrl[url] = preview
        linkPreviewOrder.removeAll { $0 == url }
        linkPreviewOrder.append(url)
        while linkPreviewOrder.count > Self.maxCachedLinkPreviews {
            let evicted = linkPreviewOrder.removeFirst()
            linkPreviewsByUrl.removeValue(forKey: evicted)
        }
    }

    @discardableResult
    public func fetchLinkPreview(url: String, cacheOnly: Bool = false) async -> LinkPreviewData? {
        if let cached = linkPreviewsByUrl[url] {
            linkPreviewOrder.removeAll { $0 == url }
            linkPreviewOrder.append(url)
            return cached
        }
        let taskKey = "\(cacheOnly ? "cache" : "full")|\(url)"
        if let inFlight = inFlightLinkPreviewTasks[taskKey] {
            return await inFlight.value
        }
        let task = Task<LinkPreviewData?, Never> { [weak self] in
            guard let self else { return nil }
            if let res = try? await self.http.getLinkPreview(url: url, cacheOnly: cacheOnly),
               let preview = res.preview,
               !preview.title.isEmpty || !preview.description.isEmpty || !(preview.imageDataUrl?.isEmpty ?? true) {
                self.cacheLinkPreview(preview, for: url)
                return preview
            }
            guard !cacheOnly, let direct = await Self.fetchLinkPreviewDirect(rawUrl: url) else {
                return nil
            }
            self.cacheLinkPreview(direct, for: url)
            return direct
        }
        inFlightLinkPreviewTasks[taskKey] = task
        let result = await task.value
        inFlightLinkPreviewTasks.removeValue(forKey: taskKey)
        return result
    }

    nonisolated private static let linkPreviewTitleRegex = try? NSRegularExpression(pattern: #"<title[^>]*>([\s\S]*?)</title>"#, options: [.caseInsensitive])
    nonisolated private static let linkPreviewMetaTagRegex = try? NSRegularExpression(pattern: #"<meta\b[^>]*>"#, options: [.caseInsensitive])
    nonisolated private static let linkPreviewAttrCacheLock = NSLock()
    nonisolated(unsafe) private static var linkPreviewAttrRegexCache: [String: NSRegularExpression] = [:]

    private nonisolated static func linkPreviewAttrRegex(for name: String) -> NSRegularExpression? {
        let key = name.lowercased()
        linkPreviewAttrCacheLock.lock()
        if let hit = linkPreviewAttrRegexCache[key] {
            linkPreviewAttrCacheLock.unlock()
            return hit
        }
        linkPreviewAttrCacheLock.unlock()
        let escaped = NSRegularExpression.escapedPattern(for: key)
        guard let re = try? NSRegularExpression(
            pattern: #"\b\#(escaped)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))"#,
            options: [.caseInsensitive]
        ) else { return nil }
        linkPreviewAttrCacheLock.lock()
        linkPreviewAttrRegexCache[key] = re
        linkPreviewAttrCacheLock.unlock()
        return re
    }

    nonisolated static func parseLinkPreviewHTML(html: String, rawUrl: String, finalUrl: URL, host: String) -> LinkPreviewData? {
        var metaMap: [String: String] = [:]
        let nsHtml = html as NSString
        let fullRange = NSRange(location: 0, length: nsHtml.length)
        if let metaRe = Self.linkPreviewMetaTagRegex,
           let propRe = Self.linkPreviewAttrRegex(for: "property"),
           let nameRe = Self.linkPreviewAttrRegex(for: "name"),
           let contentRe = Self.linkPreviewAttrRegex(for: "content") {
            let matches = metaRe.matches(in: html, range: fullRange)
            for m in matches {
                let tag = nsHtml.substring(with: m.range)
                let nsTag = tag as NSString
                let tagRange = NSRange(location: 0, length: nsTag.length)
                func extract(_ re: NSRegularExpression) -> String? {
                    guard let am = re.firstMatch(in: tag, range: tagRange) else { return nil }
                    for g in 1...3 where am.range(at: g).location != NSNotFound {
                        return nsTag.substring(with: am.range(at: g))
                    }
                    return nil
                }
                guard let key = (extract(propRe) ?? extract(nameRe))?.lowercased().trimmingCharacters(in: .whitespacesAndNewlines),
                      !key.isEmpty,
                      let val = extract(contentRe)?.trimmingCharacters(in: .whitespacesAndNewlines),
                      !val.isEmpty else { continue }
                if metaMap[key] == nil {
                    metaMap[key] = val
                }
            }
        }
        let htmlTitle: String? = {
            guard let re = Self.linkPreviewTitleRegex,
                  let m = re.firstMatch(in: html, range: fullRange),
                  let r = Range(m.range(at: 1), in: html) else { return nil }
            return String(html[r]).trimmingCharacters(in: .whitespacesAndNewlines)
        }()
        let rawTitle = metaMap["og:title"] ?? metaMap["twitter:title"] ?? htmlTitle ?? ""
        let title = rawTitle
            .replacingOccurrences(of: "&amp;", with: "&")
            .replacingOccurrences(of: "&quot;", with: "\"")
            .replacingOccurrences(of: "&#39;", with: "'")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let gateTitles: Set<String> = ["验证", "安全验证", "环境异常", "人机验证", "just a moment...", "attention required!"]
        guard !title.isEmpty, !gateTitles.contains(title.lowercased()) else { return nil }
        let desc = (metaMap["og:description"] ?? metaMap["description"] ?? metaMap["twitter:description"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let site = (metaMap["og:site_name"] ?? finalUrl.host ?? host).trimmingCharacters(in: .whitespacesAndNewlines)
        let imgRaw = metaMap["og:image:secure_url"] ?? metaMap["og:image"] ?? metaMap["twitter:image"]
        let imgResolved = imgRaw.flatMap { URL(string: $0, relativeTo: finalUrl)?.absoluteURL.absoluteString }
        let favResolved = LinkFaviconExtractor.extractCandidates(html: html, baseUrl: finalUrl).first?.absoluteString
        return LinkPreviewData(
            url: rawUrl,
            canonicalUrl: finalUrl.absoluteString,
            title: title,
            description: desc,
            siteName: site,
            hostname: finalUrl.host ?? host,
            imageDataUrl: imgResolved,
            faviconDataUrl: favResolved,
            fetchedAt: Date().timeIntervalSince1970 * 1000
        )
    }

    public nonisolated static let linkPreviewMaxBytes = 512 * 1024
    public nonisolated static let linkPreviewIconMaxBytes = 512 * 1024
    public nonisolated static let linkPreviewImageMaxBytes = 4 * 1024 * 1024

    nonisolated static func isRestrictedIPv4Bytes(_ b0: UInt8, _ b1: UInt8, _ b2: UInt8, _ b3: UInt8) -> Bool {
        if b0 == 0 || b0 == 10 || b0 == 127 { return true }
        if b0 == 100 && b1 >= 64 && b1 <= 127 { return true }
        if b0 == 169 && b1 == 254 { return true }
        if b0 == 172 && b1 >= 16 && b1 <= 31 { return true }
        if b0 == 192 && b1 == 168 { return true }
        if b0 >= 224 { return true }
        return false
    }

    nonisolated static func isRestrictedIPv6Bytes(_ bytes: [UInt8]) -> Bool {
        guard bytes.count == 16 else { return true }
        // Unspecified :: and loopback ::1
        if bytes[0..<15].allSatisfy({ $0 == 0 }) && (bytes[15] == 0 || bytes[15] == 1) {
            return true
        }
        // Link-local fe80::/10
        if bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0x80 {
            return true
        }
        // Unique local fc00::/7
        if (bytes[0] & 0xfe) == 0xfc {
            return true
        }
        // Multicast ff00::/8
        if bytes[0] == 0xff {
            return true
        }
        // IPv4-mapped ::ffff:0:0/96 or IPv4-compatible ::/96
        let isIPv4Mapped = bytes[0..<10].allSatisfy({ $0 == 0 }) && bytes[10] == 0xff && bytes[11] == 0xff
        let isIPv4Compatible = bytes[0..<12].allSatisfy({ $0 == 0 })
        if isIPv4Mapped || isIPv4Compatible {
            return isRestrictedIPv4Bytes(bytes[12], bytes[13], bytes[14], bytes[15])
        }
        return false
    }

    nonisolated static func isRestrictedSockaddr(_ addr: UnsafePointer<sockaddr>) -> Bool {
        switch Int32(addr.pointee.sa_family) {
        case AF_INET:
            let sin = UnsafeRawPointer(addr).assumingMemoryBound(to: sockaddr_in.self).pointee
            let octets = withUnsafeBytes(of: sin.sin_addr.s_addr) { Array($0) }
            guard octets.count == 4 else { return true }
            return isRestrictedIPv4Bytes(octets[0], octets[1], octets[2], octets[3])
        case AF_INET6:
            let sin6 = UnsafeRawPointer(addr).assumingMemoryBound(to: sockaddr_in6.self).pointee
            let bytes = withUnsafeBytes(of: sin6.sin6_addr) { Array($0) }
            return isRestrictedIPv6Bytes(bytes)
        default:
            return true
        }
    }

    private nonisolated static func normalizedHost(for url: URL?) -> String? {
        guard let url,
              let scheme = url.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              var host = url.host?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              !host.isEmpty else {
            return nil
        }
        if host.hasPrefix("[") && host.hasSuffix("]") && host.count >= 2 {
            host = String(host.dropFirst().dropLast())
        }
        if let zoneIdx = host.firstIndex(of: "%") {
            host = String(host[..<zoneIdx])
        }
        while host.hasSuffix(".") {
            host.removeLast()
        }
        return host.isEmpty ? nil : host
    }

    public nonisolated static func isAllowedLinkPreviewURL(_ url: URL?) -> Bool {
        guard let host = normalizedHost(for: url) else {
            return false
        }

        if host == "localhost"
            || host.hasSuffix(".localhost")
            || host.hasSuffix(".local")
            || host.hasSuffix(".internal")
            || host.hasSuffix(".lan")
            || host.hasSuffix(".home.arpa") {
            return false
        }

        var addr4 = in_addr()
        if inet_pton(AF_INET, host, &addr4) == 1 || inet_aton(host, &addr4) != 0 {
            let octets = withUnsafeBytes(of: addr4.s_addr) { Array($0) }
            guard octets.count == 4 else { return false }
            return !isRestrictedIPv4Bytes(octets[0], octets[1], octets[2], octets[3])
        }

        var addr6 = in6_addr()
        if inet_pton(AF_INET6, host, &addr6) == 1 {
            let bytes = withUnsafeBytes(of: addr6) { Array($0) }
            return !isRestrictedIPv6Bytes(bytes)
        }

        // Reject single-label non-FQDN hostnames (e.g. intranet service names).
        return host.contains(".")
    }

    nonisolated static func resolvesHostToAllowedPublicAddress(
        _ host: String,
        resolver: ((String) -> [sockaddr_storage]?)? = nil
    ) -> Bool {
        var addr4 = in_addr()
        if inet_pton(AF_INET, host, &addr4) == 1 || inet_aton(host, &addr4) != 0 {
            let octets = withUnsafeBytes(of: addr4.s_addr) { Array($0) }
            guard octets.count == 4 else { return false }
            return !isRestrictedIPv4Bytes(octets[0], octets[1], octets[2], octets[3])
        }
        var addr6 = in6_addr()
        if inet_pton(AF_INET6, host, &addr6) == 1 {
            let bytes = withUnsafeBytes(of: addr6) { Array($0) }
            return !isRestrictedIPv6Bytes(bytes)
        }

        if let resolver {
            guard let addrs = resolver(host), !addrs.isEmpty else { return false }
            for var storage in addrs {
                let restricted = withUnsafePointer(to: &storage) { ptr in
                    ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                        isRestrictedSockaddr(saPtr)
                    }
                }
                if restricted { return false }
            }
            return true
        }

        var hints = addrinfo()
        hints.ai_family = AF_UNSPEC
        hints.ai_socktype = SOCK_STREAM
        var result: UnsafeMutablePointer<addrinfo>?
        let status = host.withCString { cHost in
            getaddrinfo(cHost, nil, &hints, &result)
        }
        guard status == 0, let head = result else {
            return false
        }
        defer { freeaddrinfo(head) }

        var sawAddress = false
        var current: UnsafeMutablePointer<addrinfo>? = head
        while let info = current {
            if let sa = info.pointee.ai_addr {
                sawAddress = true
                if isRestrictedSockaddr(sa) {
                    return false
                }
            }
            current = info.pointee.ai_next
        }
        return sawAddress
    }

    public nonisolated static func resolvesToAllowedPublicAddress(_ url: URL?) -> Bool {
        guard isAllowedLinkPreviewURL(url),
              let host = normalizedHost(for: url) else {
            return false
        }
        return resolvesHostToAllowedPublicAddress(host)
    }

    public final class LinkPreviewSessionDelegate: NSObject, URLSessionTaskDelegate, Sendable {
        public static let shared = LinkPreviewSessionDelegate()

        public static func sanitizedRedirectRequest(
            for response: HTTPURLResponse,
            newRequest request: URLRequest,
            checkDNS: Bool = true
        ) -> URLRequest? {
            guard ChatViewModel.isAllowedLinkPreviewURL(request.url) else {
                return nil
            }
            if checkDNS && !ChatViewModel.resolvesToAllowedPublicAddress(request.url) {
                return nil
            }
            var sanitized = request
            RokBotHTTPClient.stripSensitiveAuthHeaders(from: &sanitized)
            if let fields = sanitized.allHTTPHeaderFields {
                for key in fields.keys {
                    let lower = key.lowercased()
                    if lower == "cookie" || lower == "cookie2" {
                        sanitized.setValue(nil, forHTTPHeaderField: key)
                    }
                }
            }
            return sanitized
        }

        public func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) {
            completionHandler(Self.sanitizedRedirectRequest(for: response, newRequest: request, checkDNS: true))
        }
    }

    public nonisolated static let linkPreviewSession: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.timeoutIntervalForRequest = 8
        cfg.timeoutIntervalForResource = 12
        cfg.httpShouldSetCookies = false
        cfg.httpCookieAcceptPolicy = .never
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        return URLSession(configuration: cfg, delegate: LinkPreviewSessionDelegate.shared, delegateQueue: nil)
    }()

    /// Ephemeral, cookie-less fallback policy shared with App-layer `ProgressiveImageLoader`.
    public enum ProgressiveImageFetchPolicy {
        public static func makeFallbackSessionConfiguration() -> URLSessionConfiguration {
            let cfg = URLSessionConfiguration.ephemeral
            cfg.timeoutIntervalForRequest = 25
            cfg.timeoutIntervalForResource = 60
            cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
            cfg.httpShouldSetCookies = false
            cfg.httpCookieAcceptPolicy = .never
            cfg.waitsForConnectivity = false
            return cfg
        }

        public static let fallbackSession: URLSession = {
            URLSession(
                configuration: makeFallbackSessionConfiguration(),
                delegate: LinkPreviewSessionDelegate.shared,
                delegateQueue: nil
            )
        }()

        public static func isAllowedFallbackURL(_ url: URL, skipDNSCheck: Bool = false) -> Bool {
            guard ChatViewModel.isAllowedLinkPreviewURL(url) else {
                return false
            }
            return skipDNSCheck || ChatViewModel.resolvesToAllowedPublicAddress(url)
        }

        public static func fetchFallbackData(
            url: URL,
            headers: [String: String] = [:],
            session: URLSession? = nil,
            skipDNSCheck: Bool? = nil
        ) async -> Data? {
            let shouldSkipDNS = skipDNSCheck ?? (session != nil)
            guard isAllowedFallbackURL(url, skipDNSCheck: shouldSkipDNS) else {
                return nil
            }
            var req = URLRequest(url: url, timeoutInterval: 25)
            headers.forEach { req.setValue($1, forHTTPHeaderField: $0) }
            RokBotHTTPClient.stripSensitiveAuthHeaders(from: &req)
            let activeSession = session ?? fallbackSession
            guard let (data, response) = try? await activeSession.data(for: req),
                  let httpResp = response as? HTTPURLResponse,
                  (200...299).contains(httpResp.statusCode),
                  !data.isEmpty else {
                return nil
            }
            return data
        }
    }

    private enum LinkPreviewAssetKind {
        case htmlPrefix
        case image
    }

    private final class LinkPreviewStreamDelegate: NSObject, URLSessionDataDelegate, URLSessionTaskDelegate, @unchecked Sendable {
        private let targetUrl: URL
        private let maxBytes: Int
        private let kind: LinkPreviewAssetKind
        private let skipDNSCheck: Bool
        private let lock = NSLock()
        private var buffer = Data()
        private var finalUrl: URL
        private var finalResponse: HTTPURLResponse?
        private var reachedCap = false
        private var rejectedResponse = false
        private var cancelledByCaller = false
        private var completed = false
        private var continuation: CheckedContinuation<(Data, HTTPURLResponse, URL)?, Never>?

        init(targetUrl: URL, maxBytes: Int, kind: LinkPreviewAssetKind, skipDNSCheck: Bool) {
            self.targetUrl = targetUrl
            self.maxBytes = maxBytes
            self.kind = kind
            self.skipDNSCheck = skipDNSCheck
            self.finalUrl = targetUrl
        }

        func attachContinuation(_ continuation: CheckedContinuation<(Data, HTTPURLResponse, URL)?, Never>) {
            let immediateResult: (Bool, (Data, HTTPURLResponse, URL)?) = lock.withLock {
                if cancelledByCaller {
                    return (true, nil)
                }
                if completed {
                    return (true, resolvedResultLocked())
                }
                self.continuation = continuation
                return (false, nil)
            }
            if immediateResult.0 {
                continuation.resume(returning: immediateResult.1)
            }
        }

        func cancelByCaller() {
            let cont: CheckedContinuation<(Data, HTTPURLResponse, URL)?, Never>? = lock.withLock {
                cancelledByCaller = true
                let c = continuation
                continuation = nil
                return c
            }
            cont?.resume(returning: nil)
        }

        private func resolvedResultLocked() -> (Data, HTTPURLResponse, URL)? {
            if rejectedResponse || cancelledByCaller || buffer.isEmpty {
                return nil
            }
            guard let resp = finalResponse else { return nil }
            return (buffer, resp, finalUrl)
        }

        func urlSession(
            _ session: URLSession,
            task: URLSessionTask,
            willPerformHTTPRedirection response: HTTPURLResponse,
            newRequest request: URLRequest,
            completionHandler: @escaping (URLRequest?) -> Void
        ) {
            completionHandler(LinkPreviewSessionDelegate.sanitizedRedirectRequest(for: response, newRequest: request, checkDNS: !skipDNSCheck))
        }

        func urlSession(
            _ session: URLSession,
            dataTask: URLSessionDataTask,
            didReceive response: URLResponse,
            completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
        ) {
            guard let httpResp = response as? HTTPURLResponse,
                  (200..<300).contains(httpResp.statusCode) else {
                lock.withLock { rejectedResponse = true }
                completionHandler(.cancel)
                return
            }
            let resolvedURL = httpResp.url ?? targetUrl
            guard ChatViewModel.isAllowedLinkPreviewURL(resolvedURL),
                  (skipDNSCheck || ChatViewModel.resolvesToAllowedPublicAddress(resolvedURL)) else {
                lock.withLock { rejectedResponse = true }
                completionHandler(.cancel)
                return
            }
            let ct = (httpResp.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
            switch kind {
            case .htmlPrefix:
                if !ct.isEmpty && !ct.contains("html") && !ct.contains("xhtml") {
                    lock.withLock { rejectedResponse = true }
                    completionHandler(.cancel)
                    return
                }
            case .image:
                if ct.contains("svg") || ct.contains("html") || ct.contains("xhtml") || ct.contains("xml") || ct.hasPrefix("text/") {
                    lock.withLock { rejectedResponse = true }
                    completionHandler(.cancel)
                    return
                }
                if httpResp.expectedContentLength > Int64(maxBytes) {
                    lock.withLock { rejectedResponse = true }
                    completionHandler(.cancel)
                    return
                }
            }
            lock.withLock {
                finalUrl = resolvedURL
                finalResponse = httpResp
                if httpResp.expectedContentLength > 0 {
                    buffer.reserveCapacity(min(Int(httpResp.expectedContentLength), maxBytes))
                }
            }
            completionHandler(.allow)
        }

        func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
            let shouldCancel: Bool = lock.withLock {
                if rejectedResponse || cancelledByCaller || reachedCap {
                    return false
                }
                switch kind {
                case .htmlPrefix:
                    let remaining = maxBytes - buffer.count
                    if remaining <= 0 {
                        reachedCap = true
                        return true
                    }
                    if data.count <= remaining {
                        buffer.append(data)
                        return false
                    } else {
                        buffer.append(data.prefix(remaining))
                        reachedCap = true
                        return true
                    }
                case .image:
                    if buffer.count + data.count > maxBytes {
                        rejectedResponse = true
                        return true
                    }
                    buffer.append(data)
                    return false
                }
            }
            if shouldCancel {
                dataTask.cancel()
            }
        }

        func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
            let (cont, result): (CheckedContinuation<(Data, HTTPURLResponse, URL)?, Never>?, (Data, HTTPURLResponse, URL)?) = lock.withLock {
                completed = true
                let c = continuation
                continuation = nil
                if rejectedResponse || cancelledByCaller || buffer.isEmpty {
                    return (c, nil)
                }
                guard let resp = finalResponse else { return (c, nil) }
                if error == nil || (kind == .htmlPrefix && reachedCap) {
                    return (c, (buffer, resp, finalUrl))
                }
                return (c, nil)
            }
            cont?.resume(returning: result)
        }
    }

    private nonisolated static func fetchLinkPreviewAsset(
        url targetUrl: URL,
        maxBytes: Int,
        kind: LinkPreviewAssetKind,
        extraHeaders: [String: String] = [:],
        session: URLSession? = nil
    ) async -> (Data, HTTPURLResponse, URL)? {
        let skipDNSCheck = (session != nil)
        guard isAllowedLinkPreviewURL(targetUrl),
              (skipDNSCheck || resolvesToAllowedPublicAddress(targetUrl)) else {
            return nil
        }
        var req = URLRequest(url: targetUrl, timeoutInterval: 8)
        for (k, v) in extraHeaders {
            req.setValue(v, forHTTPHeaderField: k)
        }
        let activeSession = session ?? Self.linkPreviewSession
        let streamDelegate = LinkPreviewStreamDelegate(
            targetUrl: targetUrl,
            maxBytes: maxBytes,
            kind: kind,
            skipDNSCheck: skipDNSCheck
        )
        let dataTask = activeSession.dataTask(with: req)
        dataTask.delegate = streamDelegate

        return await withTaskCancellationHandler {
            await withCheckedContinuation { continuation in
                streamDelegate.attachContinuation(continuation)
                dataTask.resume()
            }
        } onCancel: {
            streamDelegate.cancelByCaller()
            dataTask.cancel()
        }
    }

    public nonisolated static func fetchLinkPreviewHTML(
        url targetUrl: URL,
        maxBytes: Int = linkPreviewMaxBytes,
        extraHeaders: [String: String] = [:],
        session: URLSession? = nil
    ) async -> (Data, URL)? {
        guard let (data, _, finalUrl) = await fetchLinkPreviewAsset(
            url: targetUrl,
            maxBytes: maxBytes,
            kind: .htmlPrefix,
            extraHeaders: extraHeaders,
            session: session
        ) else {
            return nil
        }
        return (data, finalUrl)
    }

    public nonisolated static func fetchLinkPreviewImageData(
        url targetUrl: URL,
        maxBytes: Int = linkPreviewImageMaxBytes,
        extraHeaders: [String: String] = [:],
        session: URLSession? = nil
    ) async -> (Data, HTTPURLResponse, URL)? {
        await fetchLinkPreviewAsset(
            url: targetUrl,
            maxBytes: maxBytes,
            kind: .image,
            extraHeaders: extraHeaders,
            session: session
        )
    }

    nonisolated static func fetchLinkPreviewDirect(rawUrl: String, session: URLSession? = nil) async -> LinkPreviewData? {
        guard let targetUrl = URL(string: rawUrl.trimmingCharacters(in: .whitespacesAndNewlines)),
              let host = targetUrl.host?.lowercased(), !host.isEmpty else {
            return nil
        }
        let headers = [
            "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1 RokBot-LinkPreview/1.0",
            "Accept": "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
            "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        ]
        guard let (data, finalUrl) = await fetchLinkPreviewHTML(
            url: targetUrl,
            maxBytes: Self.linkPreviewMaxBytes,
            extraHeaders: headers,
            session: session
        ) else {
            return nil
        }
        let html = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1) ?? ""
        return Self.parseLinkPreviewHTML(html: html, rawUrl: rawUrl, finalUrl: finalUrl, host: finalUrl.host ?? host)
    }

    public func replayVoiceTurn(
        speaker: String,
        text: String,
        turnId: String,
        callId: String? = nil,
        voiceId: String? = nil,
        speed: Double? = nil
    ) async {
        if replayingTurnId == turnId {
            audioHelper.stopPlayback()
            replayingTurnId = nil
            return
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        replayingTurnId = turnId
        do {
            if let stream = try await http.createVoiceReplayStream(
                agentId: agentId,
                speaker: speaker,
                text: trimmed,
                voiceId: voiceId ?? voiceCall.selectedVoiceId,
                speed: speed ?? voiceCall.selectedSpeed,
                callId: callId
            ) {
                await audioHelper.playStreamURLAsync(stream.url, headers: [:], onFinished: { [weak self] in
                    if self?.replayingTurnId == turnId {
                        self?.replayingTurnId = nil
                    }
                })
                return
            }
            let resp = try await http.replayVoiceTurn(
                agentId: agentId,
                speaker: speaker,
                text: trimmed,
                voiceId: voiceId ?? voiceCall.selectedVoiceId,
                speed: speed ?? voiceCall.selectedSpeed,
                callId: callId
            )
            guard let b64 = resp.resolvedAudioBase64, let data = Data(base64Encoded: b64) else {
                if replayingTurnId == turnId {
                    replayingTurnId = nil
                }
                session.showToast(L10n.t("无法回放此语音片段", "Unable to replay voice turn"))
                return
            }
            try await audioHelper.playAudioDataAsync(data, onFinished: { [weak self] in
                if self?.replayingTurnId == turnId {
                    self?.replayingTurnId = nil
                }
            })
        } catch {
            if replayingTurnId == turnId {
                replayingTurnId = nil
            }
            session.showToast(error.localizedDescription)
        }
    }

    // MARK: - Suggestions & Ghost Completion (§4.3, §4.4)

    public func acceptGhostCompletion() {
        guard let ghost = ghostCompletion, !ghost.isEmpty else { return }
        completionTask?.cancel()
        dismissedGhostDraft = nil
        ghostCompletion = nil
        composerText += ghost
    }

    public func dismissGhostCompletion(rememberDraft: Bool = true) {
        completionTask?.cancel()
        ghostCompletion = nil
        if rememberDraft {
            dismissedGhostDraft = composerText
        } else {
            dismissedGhostDraft = nil
        }
    }

    public func tapSuggestion(_ chip: SuggestionChip) {
        let shown = suggestions.map(\.text)
        composerText = chip.text
        Task {
            try? await http.postSuggestionFeedback(agentId: agentId, action: "tap", text: chip.text, shown: shown)
        }
    }

    public func dismissSingleSuggestion(_ text: String, shown: [String]) {
        Task {
            try? await http.postSuggestionFeedback(agentId: agentId, action: "dismiss", text: text, shown: shown)
        }
    }

    private func currentSuggestionStateKey() -> String {
        let last = entries.last
        let lastId = last?.id ?? ""
        let streamingFlag = (last?.isStreaming == true) ? 1 : 0
        let contentLen = last?.content?.count ?? 0
        let edited = Int(last?.editedAtMs ?? 0)
        return "\(lastId):\(streamingFlag):\(edited):\(contentLen)|\(quote?.entryId ?? "")|\(quote?.excerpt ?? "")"
    }

    private func currentSuggestionCacheKey() -> String {
        "\(hostId)|\(agentId)|\(currentSuggestionStateKey())|\(session.effectiveLocaleCode)"
    }

    public func dismissSuggestions() {
        let shown = suggestions
            .filter { $0.kind != "phrase" && $0.kind != "quick_phrase" }
            .map(\.text)
        isSuggestionsDismissed = true
        dismissedSuggestionKey = currentSuggestionStateKey()
        suggestions = []
        if !shown.isEmpty {
            Task {
                try? await http.postSuggestionFeedback(agentId: agentId, action: "dismiss", text: "", shown: shown)
            }
        }
    }

    public func loadSuggestionsIfNeeded(
        force: Bool = false,
        isPrefetch: Bool = false,
        refresh: Bool = false,
        excludeSuggestions: [String] = []
    ) async {
        let stateKey = currentSuggestionStateKey()
        let cacheKey = currentSuggestionCacheKey()
        if force || refresh {
            isSuggestionsDismissed = false
            dismissedSuggestionKey = nil
        } else if isSuggestionsDismissed && dismissedSuggestionKey == stateKey {
            return
        }
        guard force || refresh || composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return }
        if !force && !refresh, let hit = Self.readSuggestionCache(cacheKey) {
            self.suggestions = hit.chips
            self.completionCandidates = hit.completionCandidates
            self.isSuggestionsLoading = false
            return
        }
        if !refresh && inFlightSuggestionKey == cacheKey {
            if !isPrefetch {
                self.isSuggestionsLoading = true
            }
            return
        }
        suggestionRequestSeq += 1
        let reqSeq = suggestionRequestSeq
        inFlightSuggestionKey = cacheKey
        if !isPrefetch {
            isSuggestionsLoading = true
        }
        defer {
            if inFlightSuggestionKey == cacheKey {
                inFlightSuggestionKey = nil
            }
            if reqSeq == suggestionRequestSeq {
                isSuggestionsLoading = false
            }
        }
        let lastId = entries.last?.id
        let locale = session.effectiveLocaleCode
        let quotes: [(String, String)] = quote.map { [($0.entryId, $0.excerpt)] } ?? []
        // Always send prefetch=false so legacy Hosts return HTTP 200 with full payload into client cache.
        guard let json = try? await http.fetchSuggestions(
            agentId: agentId,
            lastEntryId: lastId,
            locale: locale,
            prefetch: false,
            quotes: quotes,
            refresh: refresh,
            excludeSuggestions: excludeSuggestions
        ) else { return }
        guard reqSeq == suggestionRequestSeq else { return }
        if let echoedAgent = json["agentId"]?.text, !echoedAgent.isEmpty, echoedAgent != agentId {
            return
        }
        let source = json["source"]?.text ?? ""
        lastSuggestionSource = source
        if let en = json["enabled"]?.bool { suggestionSettings.enabled = en }
        if let aiEn = json["aiEnabled"]?.bool { suggestionSettings.aiEnabled = aiEn }
        if let learnEn = json["learningEnabled"]?.bool { suggestionSettings.learningEnabled = learnEn }
        if let localEn = json["localCompletionEnabled"]?.bool { suggestionSettings.localCompletionEnabled = localEn }
        if let ds = json["displayStyle"]?.text, (ds == "popover" || ds == "strip") {
            suggestionSettings.displayStyle = ds
        }
        if let rawPhrases = json["quickPhrases"]?.array, !(rawPhrases.isEmpty && (source == "busy" || source == "model-error")) {
            let parsedPhrases = rawPhrases.enumerated().compactMap { idx, item -> QuickPhrase? in
                if let p = QuickPhrase(json: item) { return p }
                if let txt = item.text?.trimmingCharacters(in: .whitespacesAndNewlines), !txt.isEmpty {
                    return QuickPhrase(id: "p-\(idx)", text: txt)
                }
                return nil
            }
            suggestionSettings.quickPhrases = parsedPhrases
        }
        if json["enabled"]?.bool == false { return }
        if source == "busy" {
            // Preserve quick phrases while busy; never cache busy; retry automatically when turn settles.
            self.suggestions = self.suggestions.filter { $0.kind == "phrase" || $0.kind == "quick_phrase" }
            scheduleBusySuggestionRetry(attempt: 1)
            return
        }
        var chips: [SuggestionChip] = []
        var seen = Set<String>()
        func pushChip(id: String, text: String?, kind: String) {
            let trimmed = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            guard !trimmed.isEmpty else { return }
            let key = "\(kind):\(trimmed.lowercased())"
            guard seen.insert(key).inserted else { return }
            chips.append(SuggestionChip(id: id, text: trimmed, kind: kind))
        }
        if let phrases = json["quickPhrases"]?.array {
            for (idx, item) in phrases.enumerated() {
                let text = item.text ?? item["text"]?.text
                pushChip(id: "phrase-\(idx)", text: text, kind: "phrase")
            }
        }
        if let aiList = json["aiSuggestions"]?.array {
            for (idx, item) in aiList.enumerated() {
                pushChip(id: "ai-\(idx)", text: item.text ?? item["text"]?.text, kind: "ai")
            }
        }
        if let items = json["items"]?.array {
            for (idx, item) in items.enumerated() {
                let kind = item["type"]?.text ?? "ai"
                pushChip(id: item["id"]?.text ?? "item-\(idx)", text: item["text"]?.text, kind: kind)
            }
        }
        if let list = json["suggestions"]?.array {
            for (idx, item) in list.enumerated() {
                pushChip(id: "sug-\(idx)", text: item.text ?? item["text"]?.text, kind: "ai")
            }
        }
        if let freq = json["frequentSuggestions"]?.array {
            for (idx, item) in freq.enumerated() {
                pushChip(id: "freq-\(idx)", text: item.text ?? item["text"]?.text, kind: "frequent")
            }
        }
        let candidates = (json["completionCandidates"]?.array ?? [])
            .compactMap { $0.text?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        self.suggestions = chips
        if !candidates.isEmpty {
            self.completionCandidates = candidates
        }
        let hasAiOrFreq = chips.contains { $0.kind != "phrase" && $0.kind != "quick_phrase" }
        if (source == "model" && hasAiOrFreq) || source == "phrases-only" {
            Self.writeSuggestionCache(cacheKey, entry: CachedSuggestionsEntry(
                chips: chips,
                completionCandidates: candidates.isEmpty ? self.completionCandidates : candidates,
                at: Date()
            ))
        }
    }

    private func scheduleBusySuggestionRetry(attempt: Int) {
        guard attempt <= 6 else { return }
        suggestionBusyRetryTask?.cancel()
        suggestionBusyRetryTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 2_500_000_000)
            guard !Task.isCancelled, let self, !self.isRunning else { return }
            await self.loadSuggestionsIfNeeded(force: false, isPrefetch: true)
        }
    }

    private func prefetchSuggestions() async {
        await loadSuggestionsIfNeeded(force: false, isPrefetch: true)
    }

    private func onComposerTextChanged(previousText: String) {
        scheduleDraftSave()
        completionTask?.cancel()

        let text = composerText
        if dismissedGhostDraft != nil && dismissedGhostDraft != text {
            dismissedGhostDraft = nil
        }

        // Prefix-slice existing ghost completion when user types forward matching it
        if let existing = ghostCompletion, !existing.isEmpty,
           let sliced = GhostCompletionHelper.sliceForward(previousDraft: previousText, newDraft: text, previousGhost: existing) {
            ghostCompletion = sliced
        } else {
            ghostCompletion = nil
        }

        guard suggestionSettings.enabled,
              suggestionSettings.completionEnabled,
              !isEditingMessage,
              dismissedGhostDraft != text else {
            ghostCompletion = nil
            return
        }

        guard !text.contains("\n") else {
            ghostCompletion = nil
            return
        }
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.count >= 2, !trimmed.hasPrefix("/"), !text.contains("```") else {
            ghostCompletion = nil
            return
        }

        if let cached = ghostCache.get(text) {
            let cleaned = GhostCompletionHelper.sanitize(draft: text, raw: cached)
            if !cleaned.isEmpty {
                ghostCompletion = cleaned
                return
            }
        }

        completionTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 350_000_000)
            guard !Task.isCancelled, let self else { return }
            guard self.composerText == text,
                  self.suggestionSettings.enabled,
                  self.suggestionSettings.completionEnabled,
                  !self.isEditingMessage,
                  self.dismissedGhostDraft != text else { return }
            if let raw = try? await self.http.fetchCompletion(agentId: self.agentId, text: text),
               !Task.isCancelled,
               self.composerText == text {
                let cleaned = GhostCompletionHelper.sanitize(draft: text, raw: raw)
                if !cleaned.isEmpty {
                    self.ghostCache.put(text, value: cleaned)
                    self.ghostCompletion = cleaned
                }
            }
        }
    }

    // MARK: - Draft Persistence (§9.2)

    private func scheduleDraftSave() {
        draftSaveTask?.cancel()
        draftSaveTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 300_000_000)
            guard !Task.isCancelled else { return }
            await self?.saveDraftNow()
        }
        guard !isHydratingRemoteDraft else { return }
        remoteDraftSyncTask?.cancel()
        remoteDraftSyncTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            guard !Task.isCancelled else { return }
            await self?.syncRemoteDraftNow()
        }
    }

    private func flushDraftSaveSync() {
        draftSaveTask?.cancel()
        remoteDraftSyncTask?.cancel()
        Task { await saveDraftNow() }
    }

    private func syncRemoteDraftNow() async {
        let trimmed = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty && quote == nil {
            try? await http.clearAgentDraft(agentId: agentId)
        } else {
            _ = try? await http.saveAgentDraft(
                agentId: agentId,
                text: composerText,
                replyTo: quote?.entryId
            )
        }
    }

    private func saveDraftNow() async {
        guard !hostId.isEmpty else { return }
        let draftAttachments = attachments.map {
            DraftAttachment(
                id: $0.id,
                localPath: $0.localPath,
                name: $0.name,
                mimeType: $0.mimeType,
                size: $0.sizeBytes,
                uploadId: $0.uploadId,
                uploadedOffset: Int($0.progress * Double($0.sizeBytes)),
                committedPath: $0.committedPath
            )
        }
        let draft = AgentDraft(text: composerText, quote: quote, attachments: draftAttachments)
        try? await store.saveDraft(draft, hostId: hostId, agentId: agentId)
    }

    // MARK: - SSE Event Handling

    private func handleSSE(_ event: HostSSEEvent) {
        switch event.channel {
        case "transcript":
            let type = event.payload["type"]?.string
            if type == "snapshot" {
                let target = event.payload["activeAgentId"]?.text ?? event.payload["agentId"]?.text
                guard target == agentId else { return }
                clearPendingStreamBuffers()
                let list = (event.payload["entries"]?.array ?? []).compactMap { TranscriptNormaliser.normalise($0) }
                let snapNextBefore = event.payload["nextBeforeSeq"]?.double
                if list.isEmpty {
                    nextBeforeSeq = nil
                    windowReachesBoundary = true
                    olderLoadError = nil
                } else if snapNextBefore != nil {
                    nextBeforeSeq = snapNextBefore
                    windowReachesBoundary = false
                }
                applyTranscriptList(list, replace: true)
            } else if type == "appended" || type == "updated" {
                guard event.payload["agentId"]?.text == agentId else { return }
                if let raw = event.payload["entry"], let entry = TranscriptNormaliser.normalise(raw) {
                    if entry.isStreaming && entry.role != "user" {
                        pendingStreamingEntries[entry.id] = entry
                        scheduleAdaptiveStreamFlush()
                    } else {
                        flushPendingStreamBuffersNow()
                        upsertTranscriptEntry(entry)
                    }
                }
            } else if type == "removed" {
                guard event.payload["agentId"]?.text == agentId else { return }
                flushPendingStreamBuffersNow()
                let ids = Set(event.payload["entryIds"]?.array?.compactMap(\.string) ?? [])
                entries.removeAll { ids.contains($0.id) }
                recordRemovedRevisions(ids)
            }

        case "reasoning":
            // Internal reasoning deltas are kept hidden from chat UI.
            break

        case "task-progress":
            guard event.payload["agentId"]?.text == agentId else { return }
            let rawSnap = event.payload["snapshot"]
            let progressJSON = rawSnap?["activeProgress"] ?? rawSnap ?? event.payload["activeProgress"]
            activeProgress = progressJSON.flatMap { $0.isNull ? nil : AgentActiveProgress(json: $0) }
            taskProgressText = progressJSON?["summary"]?.text ?? progressJSON?["title"]?.text ?? progressJSON?["currentStep"]?.text ?? activeProgress?.headline
            recomputeBackgroundTasks()

        default:
            break
        }
    }

    private func clearPendingStreamBuffers() {
        streamFlushTask?.cancel()
        streamFlushTask = nil
        pendingReasoningDeltas.removeAll()
        pendingReasoningOrder.removeAll()
        pendingStreamingEntries.removeAll()
        streamFlushPacer.reset()
    }

    private func scheduleAdaptiveStreamFlush() {
        let nowNs = DispatchTime.now().uptimeNanoseconds
        let elapsedMs = lastStreamFlushNs == 0 ? streamFlushPacer.currentIntervalMs : Double(nowNs - lastStreamFlushNs) / 1_000_000.0
        if streamFlushTask == nil && elapsedMs >= streamFlushPacer.currentIntervalMs {
            flushPendingStreamBuffersNow()
            return
        }
        guard streamFlushTask == nil else { return }
        let remainingMs = max(1.0, streamFlushPacer.currentIntervalMs - elapsedMs)
        streamFlushTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(remainingMs * 1_000_000.0))
            guard !Task.isCancelled else { return }
            self?.flushPendingStreamBuffersNow()
        }
    }

    private func flushPendingStreamBuffersNow() {
        streamFlushTask?.cancel()
        streamFlushTask = nil
        guard !pendingReasoningDeltas.isEmpty || !pendingStreamingEntries.isEmpty else { return }

        let startNs = DispatchTime.now().uptimeNanoseconds

        if !pendingReasoningDeltas.isEmpty || !pendingStreamingEntries.isEmpty {
            if !pendingReasoningDeltas.isEmpty {
                var nextEntries = entries
                var indexMap: [String: Int] = Dictionary(minimumCapacity: nextEntries.count)
                for (i, e) in nextEntries.enumerated() {
                    indexMap[e.id] = i
                }
                for entryId in pendingReasoningOrder {
                    guard let delta = pendingReasoningDeltas[entryId], !delta.isEmpty else { continue }
                    if let idx = indexMap[entryId] {
                        nextEntries[idx].content = (nextEntries[idx].content ?? "") + delta
                        nextEntries[idx].isStreaming = true
                    } else {
                        var e = TranscriptEntry(id: entryId, kind: "reasoning", content: delta, isStreaming: true)
                        e.timestampMs = Date().timeIntervalSince1970 * 1000
                        indexMap[entryId] = nextEntries.count
                        nextEntries.append(e)
                    }
                }
                entries = nextEntries
                pendingReasoningDeltas.removeAll()
                pendingReasoningOrder.removeAll()
            }

            if !pendingStreamingEntries.isEmpty {
                let batched = pendingStreamingEntries.values
                pendingStreamingEntries.removeAll()
                for entry in batched {
                    upsertTranscriptEntry(entry)
                }
            }
        }

        let endNs = DispatchTime.now().uptimeNanoseconds
        lastStreamFlushNs = endNs
        let durationMs = Double(endNs &- startNs) / 1_000_000.0
        streamFlushPacer.recordFlush(durationMs: durationMs)
    }

    private func applyTranscriptList(_ newList: [TranscriptEntry], replace: Bool) {
        let filteredList = newList.filter { $0.kind != "reasoning" && $0.kind != "thinking" }
        if replace {
            let localFailed = entries.filter { $0.localSendStatus != nil }
            let localVoiceCalls = entries.filter { $0.id.hasPrefix("local-call-") && $0.voiceCallReceipt != nil }
            entries = filteredList
            reconcileToolResults()
            let serverEntries = filteredList.filter { !$0.id.hasPrefix("local-") && !$0.id.hasPrefix("outbox-") }
            outboxEntries.removeAll { item in
                serverEntries.contains { Self.shouldReconcileOutboxItem(item, incoming: $0) }
            }
            for item in localFailed {
                if serverEntries.contains(where: { Self.shouldReconcileOptimisticEntry(local: item, incoming: $0) }) {
                    continue
                }
                entries.append(item)
            }
            for item in localVoiceCalls {
                if let cid = item.voiceCallReceipt?.callId,
                   !cid.isEmpty,
                   filteredList.contains(where: { $0.voiceCallReceipt?.callId == cid || $0.call?.callId == cid }) {
                    continue
                }
                entries.append(item)
            }
            updateRunningStateFromTail()
        }
    }

    private func recordEntryRevision(_ id: String) {
        transcriptRevision += 1
        entryRevisions[id] = transcriptRevision
        removedRevisions.removeValue(forKey: id)
        if entryRevisions.count > 512, let oldest = entryRevisions.min(by: { $0.value < $1.value })?.key {
            entryRevisions.removeValue(forKey: oldest)
        }
    }

    private func recordRemovedRevisions<S: Sequence>(_ ids: S) where S.Element == String {
        transcriptRevision += 1
        for id in ids where !id.isEmpty {
            removedRevisions[id] = transcriptRevision
            entryRevisions.removeValue(forKey: id)
        }
        if removedRevisions.count > 256 {
            let overflow = removedRevisions.count - 256
            let oldest = removedRevisions.sorted { $0.value < $1.value }.prefix(overflow).map(\.key)
            for key in oldest {
                removedRevisions.removeValue(forKey: key)
            }
        }
    }

    public func appendOptimisticVoiceCallReceipt(_ receipt: VoiceCallReceipt) {
        let localId = "local-call-\(receipt.callId)"
        guard !entries.contains(where: {
            $0.id == localId
                || (!receipt.callId.isEmpty && ($0.voiceCallReceipt?.callId == receipt.callId || $0.call?.callId == receipt.callId))
        }) else { return }

        let entry = TranscriptEntry(
            id: localId,
            kind: "voice-call",
            timestampMs: receipt.endedAtMs,
            role: "assistant",
            call: VoiceCallRecord(
                callId: receipt.callId,
                durationMs: receipt.durationMs,
                startedAtMs: receipt.startedAtMs,
                endedAtMs: receipt.endedAtMs,
                ending: receipt.ending,
                summary: receipt.summary,
                turns: receipt.turns
            ),
            voiceCallReceipt: receipt
        )
        entries.append(entry)
        recordEntryRevision(localId)
    }

    private func prependOlder(_ older: [TranscriptEntry]) {
        let existingIds = Set(entries.map(\.id))
        let unique = older.filter { $0.kind != "reasoning" && $0.kind != "thinking" && !existingIds.contains($0.id) }
        guard !unique.isEmpty else { return }
        entries = (unique + entries).sorted { lhs, rhs in
            let ls = lhs.seq ?? .infinity
            let rs = rhs.seq ?? .infinity
            if ls != rs { return ls < rs }
            return lhs.timestampMs < rhs.timestampMs
        }
        reconcileToolResults()
    }

    private func upsertTranscriptEntry(_ entry: TranscriptEntry) {
        if entry.kind == "reasoning" || entry.kind == "thinking" {
            return
        }
        recordEntryRevision(entry.id)
        // Fast path for consecutive streaming deltas of an existing assistant message:
        // avoid full outbox/call scans and recomputeBackgroundTasks on every token flush.
        if entry.isStreaming && entry.role != "user",
           let idx = entries.firstIndex(where: { $0.id == entry.id }),
           entries[idx].isStreaming {
            entries[idx] = entry
            return
        }
        if entry.kind == "tool-result", let callId = entry.toolCallId {
            toolResultsByCallId[callId] = entry
            activeToolName = nil
        }
        if entry.kind == "tool-call" {
            if entry.toolStatus == "running" || entry.toolStatus == nil {
                activeToolName = entry.toolName
            } else {
                activeToolName = nil
            }
        }
        if entry.kind == "reasoning" {
            isThinkingActive = entry.isStreaming
        }
        if entry.kind == "turn-started" {
            isRunning = true
        } else if entry.kind == "turn-ended" {
            isRunning = false
            activeToolName = nil
            isThinkingActive = false
            isSuggestionsDismissed = false
            dismissedSuggestionKey = nil
            suggestionDebounceTask?.cancel()
            suggestionDebounceTask = Task { [weak self] in
                try? await Task.sleep(nanoseconds: 1_200_000_000)
                guard !Task.isCancelled else { return }
                await self?.prefetchSuggestions()
            }
        }
        if entry.role == "assistant" && !entry.isStreaming && !entry.id.hasPrefix("local-") {
            isSuggestionsDismissed = false
            dismissedSuggestionKey = nil
        }

        // Reconcile optimistic bubble and cached outbox state by exact clientNonce/kind match
        if let nonce = entry.clientNonce, !nonce.isEmpty {
            entries.removeAll { local in
                !local.id.hasPrefix("local-call-")
                    && (local.localSendStatus != nil || local.id.hasPrefix("local-") || local.id.hasPrefix("outbox-"))
                    && Self.shouldReconcileOptimisticEntry(local: local, incoming: entry)
            }
            outboxEntries.removeAll { Self.shouldReconcileOutboxItem($0, incoming: entry) }
        }

        // Reconcile optimistic voice call receipt by callId
        if let cid = entry.voiceCallReceipt?.callId ?? entry.call?.callId, !cid.isEmpty,
           let localCallIdx = entries.firstIndex(where: {
               $0.id.hasPrefix("local-call-") && ($0.voiceCallReceipt?.callId == cid || $0.call?.callId == cid)
           }) {
            entries.remove(at: localCallIdx)
        }

        let isNewVisibleEntry: Bool
        let settledInPlace: Bool
        if let idx = entries.firstIndex(where: { $0.id == entry.id }) {
            let prev = entries[idx]
            settledInPlace = prev.isStreaming && !entry.isStreaming
            entries[idx] = entry
            isNewVisibleEntry = false
        } else {
            entries.append(entry)
            settledInPlace = false
            isNewVisibleEntry = TranscriptNormaliser.isVisibleInChat(entry) && entry.role != "user" && entry.kind != "user-attachment"
        }

        if settledInPlace && !isRunning {
            isSuggestionsDismissed = false
            dismissedSuggestionKey = nil
            suggestionDebounceTask?.cancel()
            suggestionDebounceTask = Task { [weak self] in
                try? await Task.sleep(nanoseconds: 450_000_000)
                guard !Task.isCancelled else { return }
                await self?.prefetchSuggestions()
            }
        }

        if isNewVisibleEntry && explicitManualUnreadEntryId == nil {
            let wm = max(Date().timeIntervalSince1970 * 1000, entry.timestampMs)
            session.home.markAgentReadLocally(id: agentId, nowMs: wm)
            session.syncActiveChatReadDebounced(agentId: agentId)
        }

        if isNewVisibleEntry && !isReaderPinnedToBottom {
            unreadBelowCount += 1
            if firstArrivalEntryId == nil {
                firstArrivalEntryId = entry.id
            }
        }

        recomputeBackgroundTasks()

        if !hostId.isEmpty {
            if entry.kind == "turn-ended" {
                flushTailSaveNow()
            } else if !entry.isStreaming {
                scheduleTailSave()
            }
        }
    }

    private func scheduleTailSave() {
        isTailDirty = true
        tailSaveTask?.cancel()
        tailSaveTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            guard !Task.isCancelled else { return }
            self?.flushTailSaveNow()
        }
    }

    private func flushTailSaveNow() {
        tailSaveTask?.cancel()
        tailSaveTask = nil
        guard !hostId.isEmpty, isTailDirty else { return }
        isTailDirty = false
        let toSave = entries.filter { $0.localSendStatus == nil }
        let hid = hostId
        let aid = agentId
        let storeRef = store
        Task.detached(priority: .utility) {
            try? await storeRef.saveTail(toSave, hostId: hid, agentId: aid)
        }
    }

    public func syncActiveProgressFromAgent(_ progress: AgentActiveProgress?) {
        if activeProgress == progress { return }
        activeProgress = progress
        taskProgressText = progress?.currentStep ?? progress?.title ?? progress?.summary ?? progress?.headline
        recomputeBackgroundTasks()
    }

    private func recomputeBackgroundTasks() {
        let runningSubagents = entries.filter {
            $0.kind == "subagent" && ($0.subagentStatus == "running" || $0.subagentStatus == "pending")
        }.count
        if let prog = activeProgress {
            let explicitBg = max(0, prog.runningWorkers) + max(0, prog.runningJobs)
            let isWorkerLane = prog.phase?.lowercased() == "working" &&
                (prog.lane?.lowercased() == "worker" || prog.kind?.lowercased() == "workers")
            let bgCount = max(explicitBg, prog.workersPreview.count, isWorkerLane ? 1 : 0)
            let needsAttention = prog.pendingApprovals > 0 || prog.planStatus == "awaiting_approval" || prog.goalStatus == "blocked"
            let hasActiveGoal = prog.goalStatus == "active"
            let hasLiveStep = isRunning && prog.liveStepIndex != nil
            if bgCount > 0 || needsAttention || hasActiveGoal || hasLiveStep ||
                prog.total > 0 || prog.open > 0 || prog.blocked > 0 ||
                prog.phase == "background" || prog.phase == "scheduled" {
                activeBackgroundTasks = max(1, bgCount + runningSubagents + prog.pendingApprovals + (prog.open + prog.blocked))
                return
            }
        }
        activeBackgroundTasks = runningSubagents
    }

    private func reconcileToolResults() {
        for e in entries where e.kind == "tool-result" {
            if let callId = e.toolCallId {
                toolResultsByCallId[callId] = e
            }
        }
    }

    private func updateRunningStateFromTail() {
        activeToolName = nil
        isThinkingActive = false
        for e in entries.reversed() {
            if e.kind == "turn-ended" { isRunning = false; break }
            if e.kind == "tool-call" && (e.toolStatus == "running" || e.toolStatus == nil) && activeToolName == nil {
                activeToolName = e.toolName
            }
            if e.kind == "reasoning" && e.isStreaming {
                isThinkingActive = true
            }
            if e.kind == "turn-started" { isRunning = true; break }
            if e.isStreaming { isRunning = true; break }
        }
        recomputeBackgroundTasks()
    }

    func computeFirstNewDivider() {
        if let manualId = explicitManualUnreadEntryId {
            firstNewEntryId = visibleEntries.contains(where: { $0.id == manualId }) ? manualId : nil
            return
        }
        guard lastViewedAtOnOpen > 0 else {
            firstNewEntryId = nil
            return
        }
        let latestUserIdx = visibleEntries.lastIndex(where: { $0.role == "user" || $0.kind == "user-attachment" })
        let latestUserTs = latestUserIdx.map { visibleEntries[$0].timestampMs } ?? 0
        let effectiveCutoffTs = max(lastViewedAtOnOpen, latestUserTs)
        let startIndex = (latestUserIdx ?? -1) + 1
        guard startIndex < visibleEntries.count else {
            firstNewEntryId = nil
            return
        }
        firstNewEntryId = visibleEntries[startIndex...].first(where: { entry in
            entry.role != "user" && entry.kind != "user-attachment" && entry.timestampMs > effectiveCutoffTs
        })?.id
    }

    func setLastViewedAtOnOpenForTesting(_ ts: Double) {
        lastViewedAtOnOpen = ts
    }

    func applyTranscriptListForTesting(_ list: [TranscriptEntry]) {
        applyTranscriptList(list, replace: true)
    }

    private static func shouldReconcileOutboxItem(
        _ item: OutboxItem,
        incoming: TranscriptEntry
    ) -> Bool {
        guard !item.clientNonce.isEmpty, incoming.clientNonce == item.clientNonce else {
            return false
        }
        let itemHasText = !item.prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if itemHasText {
            return incoming.kind == "message" && incoming.role == "user"
        }
        return incoming.kind == "user-attachment"
            || (incoming.kind == "message" && incoming.role == "user")
    }

    func reconcileFlushedOutboxItem(id: String, clientNonce: String) {
        outboxEntries.removeAll {
            $0.id == id || (!clientNonce.isEmpty && $0.clientNonce == clientNonce)
        }
        entries.removeAll { $0.id == "outbox-\(id)" }
    }

    func applyTranscriptEventForTesting(_ event: HostSSEEvent) {
        handleSSE(event)
    }

    func setOutboxEntriesForTesting(_ items: [OutboxItem]) {
        outboxEntries = items
        mergeOutboxIntoEntries()
    }

    func triggerMergeOutboxIntoEntriesForTesting() {
        mergeOutboxIntoEntries()
    }

    private func mergeOutboxIntoEntries() {
        let serverEntries = entries.filter { !$0.id.hasPrefix("local-") && !$0.id.hasPrefix("outbox-") }
        outboxEntries.removeAll { item in
            serverEntries.contains { Self.shouldReconcileOutboxItem(item, incoming: $0) }
        }
        for item in outboxEntries {
            if !entries.contains(where: { $0.clientNonce == item.clientNonce }) {
                entries.append(TranscriptEntry(
                    id: "outbox-\(item.id)",
                    kind: "message",
                    timestampMs: item.createdAtMs,
                    role: "user",
                    content: item.prompt,
                    clientNonce: item.clientNonce,
                    localSendStatus: .failed,
                    localSendError: item.lastError
                ))
            }
        }
    }

    public func resetUnreadBelow() {
        if unreadBelowCount != 0 {
            unreadBelowCount = 0
        }
        firstArrivalEntryId = nil
    }

    // MARK: - Form Validation & Lightbox Presentation Helpers (Round 5 Track D3)

    public static func validateRequiredFormFields(
        _ fields: [FormFieldDescriptor],
        values: [String: String]
    ) -> String? {
        var missingLabels: [String] = []
        for f in fields where f.required {
            let t = f.type.lowercased()
            if t == "boolean" || t == "switch" || t == "toggle" { continue }
            let val = (values[f.id] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if val.isEmpty {
                let label = f.label.trimmingCharacters(in: .whitespacesAndNewlines)
                missingLabels.append(label.isEmpty ? f.id : label)
            }
        }
        guard !missingLabels.isEmpty else { return nil }
        if missingLabels.count == 1, let first = missingLabels.first {
            return L10n.t("请填写必填项：\(first)", "Please fill in required field: \(first)")
        }
        return L10n.t(
            "请填写 \(missingLabels.count) 个必填项",
            "Please fill in \(missingLabels.count) required fields."
        )
    }

    public static func validateWidgetAnswers(
        selectedValues: [String],
        customInput: String
    ) -> String? {
        let hasSelection = selectedValues.contains {
            !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        }
        let hasCustom = !customInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if hasSelection || hasCustom {
            return nil
        }
        return L10n.t("请选择至少一项或输入内容", "Please select an option or enter a response.")
    }

    public static func lightboxCounterLabel(currentIndex: Int, totalCount: Int) -> String? {
        guard totalCount > 1 else { return nil }
        let clamped = min(max(0, currentIndex), totalCount - 1)
        return "\(clamped + 1) / \(totalCount)"
    }

    public nonisolated static let allowedExternalOpenURLSchemes: Set<String> = ["http", "https", "mailto"]

    /// Validates and sanitizes an external URL before handing off to the system `openURL` handler:
    /// - `http` / `https`: delegates to `WebViewURLPolicy.safeExternalBrowserURL` (rejects userinfo, strips `ticket=`).
    /// - `mailto`: requires a non-empty recipient/query payload without control characters or host userinfo.
    public nonisolated static func safeExternalOpenURL(_ url: URL?) -> URL? {
        guard let url, let scheme = url.scheme?.lowercased(), allowedExternalOpenURLSchemes.contains(scheme) else {
            return nil
        }
        if scheme == "http" || scheme == "https" {
            return WebViewURLPolicy.safeExternalBrowserURL(url)
        }
        let raw = url.absoluteString
        if raw.rangeOfCharacter(from: .controlCharacters) != nil {
            return nil
        }
        guard url.user == nil, url.password == nil, url.host == nil else {
            return nil
        }
        let remainder = raw.dropFirst("mailto:".count).trimmingCharacters(in: .whitespacesAndNewlines)
        guard !remainder.isEmpty else {
            return nil
        }
        return url
    }

    /// Validates that a URL is safe to hand off to the system `openURL` handler (`http`, `https`, or `mailto`).
    public nonisolated static func isAllowedExternalOpenURL(_ url: URL?) -> Bool {
        safeExternalOpenURL(url) != nil
    }
}

/// Serializes Live Activity upsert/end operations per `activityId` with a monotonic generation counter
/// so superseded `upsertActivity` calls cannot duplicate `Activity.request` or resurrect ended activities.
@MainActor
public final class LiveActivityOperationCoordinator {
    private var generationById: [String: UInt64] = [:]
    private var tailTaskById: [String: Task<Void, Never>] = [:]
    private var tailSequenceById: [String: UInt64] = [:]

    public init() {}

    @discardableResult
    public func bumpGeneration(for activityId: String) -> UInt64 {
        let next = (generationById[activityId] ?? 0) &+ 1
        generationById[activityId] = next
        return next
    }

    public func isCurrent(generation: UInt64, for activityId: String) -> Bool {
        generationById[activityId] == generation
    }

    @discardableResult
    public func enqueue(
        activityId: String,
        operation: @escaping @MainActor (UInt64) async -> Void
    ) -> Task<Void, Never> {
        let gen = bumpGeneration(for: activityId)
        let seq = (tailSequenceById[activityId] ?? 0) &+ 1
        tailSequenceById[activityId] = seq
        let prev = tailTaskById[activityId]
        let next = Task { @MainActor [weak self] in
            if let prev {
                await prev.value
            }
            if let self, self.isCurrent(generation: gen, for: activityId) {
                await operation(gen)
            }
            guard let self else { return }
            if self.isCurrent(generation: gen, for: activityId) || self.tailSequenceById[activityId] == seq {
                self.tailTaskById.removeValue(forKey: activityId)
                self.tailSequenceById.removeValue(forKey: activityId)
            }
        }
        tailTaskById[activityId] = next
        return next
    }

    public func bumpAllGenerations(extraIds: [String] = []) {
        let allIds = Set(generationById.keys).union(tailTaskById.keys).union(extraIds)
        for id in allIds {
            bumpGeneration(for: id)
        }
    }

    public func drainAll() async {
        let tasks = Array(tailTaskById.values)
        for task in tasks {
            await task.value
        }
    }

    public var pendingTailTaskCountForTesting: Int {
        tailTaskById.count
    }

    public func hasPendingTailTaskForTesting(activityId: String) -> Bool {
        tailTaskById[activityId] != nil
    }
}
