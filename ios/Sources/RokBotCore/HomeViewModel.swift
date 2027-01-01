import Foundation

// MARK: - Home ViewModel (UX_SPEC §3)

@MainActor
@Observable
public final class HomeViewModel {
    public static let listArrangementDefaultsKey = "rokbot.listArrangement"
    private static let localMainClearedSentinel = "__cleared__"

    public private(set) var agents: [AgentSummary] = []
    private var agentsById: [String: AgentSummary] = [:]
    private var localReadWatermarks: [String: Double] = [:]
    private var explicitlyUnreadAgentIds: Set<String> = []
    public private(set) var activeChatAgentId: String? = nil
    public private(set) var settings: HostSettings = HostSettings()
    private var arrangementRevision: Int = 0
    @ObservationIgnored private var cachedGroups: [HomeSectionGroup] = []
    @ObservationIgnored private var cachedOfficialSections: [HomeOfficialSection] = []
    @ObservationIgnored private var cachedFlatAgents: [AgentSummary] = []
    @ObservationIgnored private var cachedPinnedAgents: [AgentSummary] = []
    @ObservationIgnored private var cachedHiddenAgents: [AgentSummary] = []
    @ObservationIgnored private var cachedSidebarSections: [SidebarSection] = []
    @ObservationIgnored private var cachedSectionByAgentId: [String: SidebarSection] = [:]
    @ObservationIgnored private var cachedPinnedAgentIds: [String] = []
    @ObservationIgnored private var lastLiveActivitySig: Int = 0
    public private(set) var liveActivitySyncRevision: Int = 0
    public var pinnedAgents: [AgentSummary] {
        _ = arrangementRevision
        return cachedPinnedAgents
    }
    public var hiddenAgents: [AgentSummary] {
        _ = arrangementRevision
        return cachedHiddenAgents
    }
    public var customSidebarSections: [SidebarSection] {
        _ = arrangementRevision
        return cachedSidebarSections
    }
    public var groups: [HomeSectionGroup] {
        _ = arrangementRevision
        if groupsDirty {
            let filtered = currentFilteredAgents()
            let pinnedSet = Set(cachedPinnedAgentIds)
            let unpinnedForGroups = filtered.filter { !pinnedSet.contains($0.id) }
            cachedGroups = HomeArrangement.arrange(agents: unpinnedForGroups, pinnedIds: [])
            groupsDirty = false
        }
        return cachedGroups
    }
    public var officialSections: [HomeOfficialSection] {
        _ = arrangementRevision
        if officialSectionsDirty {
            let filtered = currentFilteredAgents()
            cachedOfficialSections = HomeArrangement.arrangeOfficial(
                agents: filtered,
                pinnedIds: cachedPinnedAgentIds,
                sidebarSections: cachedSidebarSections
            )
            officialSectionsDirty = false
        }
        return cachedOfficialSections
    }
    public var flatAgents: [AgentSummary] {
        _ = arrangementRevision
        if flatAgentsDirty {
            let filtered = currentFilteredAgents()
            cachedFlatAgents = HomeArrangement.arrangeFlat(agents: filtered, pinnedIds: cachedPinnedAgentIds)
            flatAgentsDirty = false
        }
        return cachedFlatAgents
    }
    @ObservationIgnored private var groupsDirty: Bool = false
    @ObservationIgnored private var officialSectionsDirty: Bool = false
    @ObservationIgnored private var flatAgentsDirty: Bool = false
    /// Persisted session list arrangement: `"official"` (Default BOT grouping: 置顶 + custom sections + 其他 Bot) or `"lastMessage"` (4-status grouping).
    public private(set) var listArrangement: String = HomeListArrangement.official.rawValue
    public private(set) var draftsByAgentId: [String: AgentDraft] = [:]
    public private(set) var collapseState: SectionCollapseState = SectionCollapseState()
    public private(set) var collapsedSectionIds: Set<String> = []
    public private(set) var mainAgentId: String? = nil
    public private(set) var unreadFilter: HomeUnreadFilter = .all
    public private(set) var searchResults: [SearchHit] = []
    public private(set) var searchCoverage: SearchCoverage?
    public private(set) var searchContinuation: String?
    public private(set) var searchMatchedBots: [MatchedBotSummary] = []
    public private(set) var searchMediaResults: [SearchMediaHit] = []
    public private(set) var searchMediaCoverage: SearchCoverage?
    public private(set) var searchMediaContinuation: String?
    public private(set) var isSearching: Bool = false
    public var pendingJumpEntryId: String?

    public var isGroupedArrangement: Bool {
        listArrangement == HomeListArrangement.lastMessage.rawValue
    }

    private let http: RokBotHTTPClient
    private let store: PersistenceStore
    private let userDefaults: UserDefaults
    private var hostId: String = ""

    public init(http: RokBotHTTPClient, store: PersistenceStore, userDefaults: UserDefaults = .standard) {
        self.http = http
        self.store = store
        self.userDefaults = userDefaults
        let saved = userDefaults.string(forKey: Self.listArrangementDefaultsKey)
        self.listArrangement = HomeListArrangement.normalized(saved).rawValue
    }

    public static func canonicalSectionKey(_ sectionId: String) -> String {
        sectionId.hasPrefix("section:") ? String(sectionId.dropFirst("section:".count)) : sectionId
    }

    public func configure(hostId: String) async {
        self.hostId = hostId
        collapseState = await store.loadSectionCollapse(hostId: hostId)
        collapsedSectionIds = Set(collapseState.custom.compactMap { $0.value ? Self.canonicalSectionKey($0.key) : nil })
        syncCustomCollapseState()
        draftsByAgentId = await store.loadAllDrafts(hostId: hostId)
    }

    private func localMainAgentKey(_ id: String) -> String {
        "rokbot.localMainAgent.\(id.isEmpty ? "default" : id)"
    }

    private func loadLocalMainAgentRaw() -> String? {
        guard let raw = userDefaults.string(forKey: localMainAgentKey(hostId))?.trimmingCharacters(in: .whitespacesAndNewlines),
              !raw.isEmpty else { return nil }
        return raw
    }

    private func saveLocalMainAgentOverride(_ value: String?) {
        let key = localMainAgentKey(hostId)
        if let value, !value.isEmpty {
            userDefaults.set(value, forKey: key)
        } else {
            userDefaults.removeObject(forKey: key)
        }
    }

    public func isMainBot(_ agent: AgentSummary) -> Bool {
        if let mainAgentId, !mainAgentId.isEmpty {
            return agent.id == mainAgentId
        }
        return agent.isMain
    }

    public func reset() {
        hostId = ""
        agents = []
        agentsById = [:]
        settings = HostSettings()
        cachedGroups = []
        cachedOfficialSections = []
        cachedFlatAgents = []
        _cachedVisibleBots = []
        _lastVisibleBotsAppearanceSig = 0
        visibleBotsAppearanceVersion &+= 1
        groupsDirty = false
        officialSectionsDirty = false
        arrangementRevision &+= 1
        draftsByAgentId = [:]
        mainAgentId = nil
        localReadWatermarks = [:]
        explicitlyUnreadAgentIds = []
        activeChatAgentId = nil
        collapseState = SectionCollapseState()
        collapsedSectionIds = []
        unreadFilter = .all
        searchResults = []
        searchCoverage = nil
        searchContinuation = nil
        searchMatchedBots = []
        searchMediaResults = []
        searchMediaCoverage = nil
        searchMediaContinuation = nil
        pendingJumpEntryId = nil
        lastLiveActivitySig = 0
        liveActivitySyncRevision &+= 1
    }

    public func setUnreadFilter(_ filter: HomeUnreadFilter) {
        unreadFilter = filter
        rebuildGroups()
    }

    public func consumePendingJumpEntryId() -> String? {
        defer { pendingJumpEntryId = nil }
        return pendingJumpEntryId
    }

    public func setListArrangement(_ value: String) {
        let normalized = HomeListArrangement.normalized(value).rawValue
        listArrangement = normalized
        userDefaults.set(normalized, forKey: Self.listArrangementDefaultsKey)
        if isGroupedArrangement {
            if groupsDirty || groups.isEmpty {
                rebuildGroups()
            }
        } else if officialSectionsDirty || officialSections.isEmpty {
            rebuildGroups()
        }
    }

    @discardableResult
    public func toggleListArrangement() -> String {
        let next = isGroupedArrangement
            ? HomeListArrangement.official.rawValue
            : HomeListArrangement.lastMessage.rawValue
        setListArrangement(next)
        return next
    }

    public func applyCachedSnapshot(_ snap: HomeSnapshot) async {
        agents = snap.agents
        rebuildAgentsIndex()
        let encodedSections: [JSONValue] = snap.sidebarSections.map { sec in
            .object([
                "id": .string(sec.id),
                "name": .string(sec.name),
                "agentIds": .array(sec.agentIds.map(JSONValue.string)),
            ])
        }
        settings = HostSettings(raw: .object([
            "pinnedAgentIds": .array(snap.pinnedAgentIds.map(JSONValue.string)),
            "sidebarSections": .array(encodedSections),
        ]))
        rebuildGroups()
    }

    public func applyFreshData(agents: [AgentSummary], settings: HostSettings, mainAgentId: String? = nil) async {
        let serverMainTrimmed = mainAgentId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let settingsMainTrimmed = settings.mainAgentId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let serverMain: String? = !serverMainTrimmed.isEmpty
            ? serverMainTrimmed
            : (!settingsMainTrimmed.isEmpty ? settingsMainTrimmed : nil)
        let localRaw = loadLocalMainAgentRaw()
        let resolvedMain: String?
        if let serverMain {
            resolvedMain = serverMain
        } else if localRaw == Self.localMainClearedSentinel {
            resolvedMain = nil
        } else if let localRaw {
            resolvedMain = localRaw
        } else {
            resolvedMain = agents.first(where: { $0.isMain })?.id
        }
        let normalizedAgents: [AgentSummary]
        if serverMain != nil || localRaw != nil {
            normalizedAgents = agents.map { ag in
                var copy = ag
                copy.isMainAgentFlag = (resolvedMain != nil && ag.id == resolvedMain)
                return copy
            }
        } else {
            normalizedAgents = agents
        }
        let nextAgents = normalizedAgents.map { sanitizeReadState($0) }
        let nextCollapsed = Set(settings.collapsedSectionIds.map(Self.canonicalSectionKey))
        let unchanged = !self.agents.isEmpty
            && self.agents == nextAgents
            && self.settings == settings
            && self.mainAgentId == resolvedMain
            && self.collapsedSectionIds == nextCollapsed
        self.mainAgentId = resolvedMain
        if !unchanged {
            self.agents = nextAgents
            rebuildAgentsIndex()
            self.settings = settings
            self.collapsedSectionIds = nextCollapsed
            syncCustomCollapseState()
        }
        if !hostId.isEmpty {
            let nextDrafts = await store.loadAllDrafts(hostId: hostId)
            if nextDrafts != draftsByAgentId {
                draftsByAgentId = nextDrafts
            }
        }
        if !unchanged {
            rebuildGroups()
        }
    }

    public func replaceRoster(_ newAgents: [AgentSummary]) {
        let nextAgents = newAgents.map { sanitizeReadState($0) }
        if !agents.isEmpty && nextAgents == agents {
            return
        }
        agents = nextAgents
        rebuildAgentsIndex()
        rebuildGroups()
    }

    public func upsertAgent(_ agent: AgentSummary) {
        let cleaned = sanitizeReadState(agent)
        if let existing = agentsById[cleaned.id], existing == cleaned {
            return
        }
        if let idx = agents.firstIndex(where: { $0.id == cleaned.id }) {
            agents[idx] = cleaned
        } else {
            agents.append(cleaned)
        }
        agentsById[cleaned.id] = cleaned
        rebuildGroups()
    }

    public func updateAgentActiveProgress(agentId: String, progress: AgentActiveProgress?) {
        guard let idx = agents.firstIndex(where: { $0.id == agentId }) else { return }
        var updated = agents[idx]
        let nextText = progress?.currentStep ?? progress?.title ?? progress?.summary
        if updated.activeProgress == progress && updated.progressText == nextText {
            return
        }
        updated.activeProgress = progress
        updated.progressText = nextText
        agents[idx] = updated
        agentsById[agentId] = updated
        rebuildGroups()
    }

    public func removeAgent(id: String) {
        agents.removeAll { $0.id == id }
        agentsById.removeValue(forKey: id)
        draftsByAgentId.removeValue(forKey: id)
        rebuildGroups()
    }

    private func rebuildAgentsIndex() {
        var map: [String: AgentSummary] = Dictionary(minimumCapacity: agents.count)
        for ag in agents {
            map[ag.id] = ag
        }
        agentsById = map
    }

    public func updateSettings(_ newSettings: HostSettings) {
        settings = newSettings
        collapsedSectionIds = Set(newSettings.collapsedSectionIds.map(Self.canonicalSectionKey))
        syncCustomCollapseState()
        rebuildGroups()
    }

    public func refreshDraftIndicator(for agentId: String) async {
        guard !hostId.isEmpty else { return }
        if let d = await store.loadDraft(hostId: hostId, agentId: agentId), !d.isEmpty {
            draftsByAgentId[agentId] = d
        } else {
            draftsByAgentId.removeValue(forKey: agentId)
        }
    }

    public func toggleSection(_ key: HomeGroupKey, rowCount: Int) {
        let next = !collapseState.isCollapsed(key, rowCount: rowCount)
        collapseState.setCollapsed(key, value: next)
        guard !hostId.isEmpty else { return }
        let snapshot = collapseState
        Task { try? await store.saveSectionCollapse(snapshot, hostId: hostId) }
    }

    public func isSectionCollapsed(_ sectionId: String) -> Bool {
        collapsedSectionIds.contains(Self.canonicalSectionKey(sectionId))
    }

    private func syncCustomCollapseState() {
        var next: [String: Bool] = [:]
        for id in collapsedSectionIds {
            next[id] = true
        }
        collapseState.custom = next
    }

    /// Optimistically toggles a section ID in `collapsedSectionIds` and persists via `setHostSettings`.
    public func toggleCollapsedSectionId(_ sectionId: String) {
        let key = Self.canonicalSectionKey(sectionId)
        let previous = collapsedSectionIds
        let willCollapse = !collapsedSectionIds.contains(key)
        if willCollapse {
            collapsedSectionIds.insert(key)
        } else {
            collapsedSectionIds.remove(key)
        }
        syncCustomCollapseState()
        let sortedIds = Array(collapsedSectionIds).sorted()
        var rawObj = settings.raw.object ?? [:]
        rawObj["collapsedSectionIds"] = .array(sortedIds.map(JSONValue.string))
        settings = HostSettings(raw: .object(rawObj))

        if !hostId.isEmpty {
            let snapshot = collapseState
            Task { try? await store.saveSectionCollapse(snapshot, hostId: hostId) }
        }
        Task { [weak self] in
            guard let self else { return }
            do {
                let updated = try await self.http.setHostSettings([
                    "collapsedSectionIds": .array(sortedIds.map(JSONValue.string)),
                ])
                self.settings = updated
                self.collapsedSectionIds = Set(updated.collapsedSectionIds.map(Self.canonicalSectionKey))
                self.syncCustomCollapseState()
                if !self.hostId.isEmpty {
                    let snapshot = self.collapseState
                    try? await self.store.saveSectionCollapse(snapshot, hostId: self.hostId)
                }
            } catch {
                // Roll back optimistic state on failure if no newer mutation overwrote it.
                if self.collapsedSectionIds == Set(sortedIds) {
                    self.collapsedSectionIds = previous
                    self.syncCustomCollapseState()
                    var rollbackObj = self.settings.raw.object ?? [:]
                    rollbackObj["collapsedSectionIds"] = .array(Array(previous).sorted().map(JSONValue.string))
                    self.settings = HostSettings(raw: .object(rollbackObj))
                    if !self.hostId.isEmpty {
                        let snapshot = self.collapseState
                        try? await self.store.saveSectionCollapse(snapshot, hostId: self.hostId)
                    }
                }
            }
        }
    }

    public func toggleOfficialSection(_ sectionId: String) {
        toggleCollapsedSectionId(sectionId)
    }

    public func sectionForAgent(_ agentId: String) -> SidebarSection? {
        _ = arrangementRevision
        return cachedSectionByAgentId[agentId]
    }

    public func canMoveSectionUp(id: String) -> Bool {
        guard let idx = settings.sidebarSections.firstIndex(where: { $0.id == id }) else { return false }
        return idx > 0
    }

    public func canMoveSectionDown(id: String) -> Bool {
        let secs = settings.sidebarSections
        guard let idx = secs.firstIndex(where: { $0.id == id }) else { return false }
        return idx < secs.count - 1
    }

    public func moveSidebarSectionUp(id: String) async throws {
        try await reorderSidebarSection(id: id, delta: -1)
    }

    public func moveSidebarSectionDown(id: String) async throws {
        try await reorderSidebarSection(id: id, delta: 1)
    }

    public func reorderSidebarSection(id: String, delta: Int) async throws {
        var sections = settings.sidebarSections
        guard let idx = sections.firstIndex(where: { $0.id == id }) else { return }
        let target = idx + delta
        guard target >= 0 && target < sections.count && target != idx else { return }
        let item = sections.remove(at: idx)
        sections.insert(item, at: target)
        try await saveSidebarSections(sections)
    }

    public func createSidebarSection(name: String, agentIds: [String]) async throws {
        let normalized = SidebarSection.normalizeTitle(name)
        guard !normalized.isEmpty else {
            throw RokBotError.validation(L10n.t("请输入分组名称", "Please enter a section name"))
        }
        let selectedSet = Set(agentIds)
        var sections = settings.sidebarSections.map { sec in
            SidebarSection(
                id: sec.id,
                name: sec.displayTitle,
                agentIds: sec.agentIds.filter { !selectedSet.contains($0) },
                title: sec.displayTitle,
                collapsed: sec.collapsed
            )
        }
        let newSection = SidebarSection(
            id: "sec-\(UUID().uuidString.prefix(8).lowercased())",
            name: normalized,
            agentIds: agentIds,
            title: normalized
        )
        sections.append(newSection)
        try await saveSidebarSections(sections)
    }

    public func renameSidebarSection(id: String, name: String) async throws {
        let normalized = SidebarSection.normalizeTitle(name)
        guard !normalized.isEmpty else { return }
        var sections = settings.sidebarSections
        guard let idx = sections.firstIndex(where: { $0.id == id }) else { return }
        sections[idx].name = normalized
        sections[idx].title = normalized
        try await saveSidebarSections(sections)
    }

    public func deleteSidebarSection(id: String) async throws {
        let sections = settings.sidebarSections.filter { $0.id != id }
        try await saveSidebarSections(sections)
    }

    public func moveAgent(_ agentId: String, toSectionId sectionId: String?) async throws {
        var sections = settings.sidebarSections.map { sec in
            SidebarSection(
                id: sec.id,
                name: sec.displayTitle,
                agentIds: sec.agentIds.filter { $0 != agentId },
                title: sec.displayTitle,
                collapsed: sec.collapsed
            )
        }
        if let sectionId, let idx = sections.firstIndex(where: { $0.id == sectionId }) {
            sections[idx].agentIds.append(agentId)
        }
        try await saveSidebarSections(sections)
    }

    private func saveSidebarSections(_ sections: [SidebarSection]) async throws {
        let encoded: [JSONValue] = sections.map { sec in
            let title = sec.displayTitle
            return .object([
                "id": .string(sec.id),
                "name": .string(title),
                "title": .string(title),
                "agentIds": .array(sec.agentIds.map(JSONValue.string)),
            ])
        }
        // Optimistic update before RPC resolves
        var optimisticRaw = settings.raw.object ?? [:]
        optimisticRaw["sidebarSections"] = .array(encoded)
        let previousSettings = settings
        settings = HostSettings(raw: .object(optimisticRaw))
        rebuildGroups()
        do {
            let updated = try await http.setHostSettings(["sidebarSections": .array(encoded)])
            updateSettings(updated)
        } catch {
            settings = previousSettings
            rebuildGroups()
            throw error
        }
    }

    public func isPinned(_ agentId: String) -> Bool {
        settings.pinnedAgentIds.contains(agentId)
    }

    public func togglePin(_ agentId: String) async throws {
        var pins = settings.pinnedAgentIds
        if let idx = pins.firstIndex(of: agentId) {
            pins.remove(at: idx)
        } else {
            pins.insert(agentId, at: 0)
        }
        let updated = try await http.setHostSettings(["pinnedAgentIds": .array(pins.map(JSONValue.string))])
        updateSettings(updated)
    }

    public func setMainAgent(_ agentId: String?) async throws {
        let trimmed = agentId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let normalized = trimmed.isEmpty ? nil : trimmed
        let resolved: String?
        do {
            resolved = try await http.setMainAgentId(normalized)
            saveLocalMainAgentOverride(nil)
        } catch RokBotError.httpStatus(let code, _) where code == 400 || code == 404 || code == 405 || code == 422 || code == 501 {
            saveLocalMainAgentOverride(normalized ?? Self.localMainClearedSentinel)
            resolved = normalized
        }
        self.mainAgentId = resolved
        for idx in agents.indices {
            agents[idx].isMainAgentFlag = (resolved != nil && agents[idx].id == resolved)
        }
        rebuildAgentsIndex()
        rebuildGroups()
    }

    public func isExplicitlyUnread(_ agentId: String) -> Bool {
        explicitlyUnreadAgentIds.contains(agentId)
    }

    public func sanitizeReadState(_ agent: AgentSummary, nowMs: Double = Date().timeIntervalSince1970 * 1000) -> AgentSummary {
        if explicitlyUnreadAgentIds.contains(agent.id) {
            return agent
        }
        if agent.id == activeChatAgentId {
            var copy = agent
            copy.hasUnread = false
            copy.unreadCount = 0
            copy.lastViewedAt = max(copy.lastViewedAt, copy.lastMessageAt ?? 0, nowMs)
            return copy
        }
        if let wm = localReadWatermarks[agent.id], (agent.lastMessageAt ?? 0) <= wm {
            var copy = agent
            copy.hasUnread = false
            copy.unreadCount = 0
            copy.lastViewedAt = max(copy.lastViewedAt, wm)
            return copy
        }
        return agent
    }

    public func setActiveChatAgentId(_ agentId: String?, nowMs: Double = Date().timeIntervalSince1970 * 1000) {
        if let prevId = activeChatAgentId, !prevId.isEmpty, prevId != agentId, !explicitlyUnreadAgentIds.contains(prevId) {
            let wm = max(nowMs, agentsById[prevId]?.lastMessageAt ?? 0)
            localReadWatermarks[prevId] = max(localReadWatermarks[prevId] ?? 0, wm)
            markAgentReadLocally(id: prevId, nowMs: wm)
        }
        activeChatAgentId = agentId
        if let agentId, !agentId.isEmpty {
            explicitlyUnreadAgentIds.remove(agentId)
            let wm = max(nowMs, agentsById[agentId]?.lastMessageAt ?? 0)
            markAgentReadLocally(id: agentId, nowMs: wm)
        }
    }

    public func markAgentReadLocally(id agentId: String, nowMs: Double = Date().timeIntervalSince1970 * 1000) {
        explicitlyUnreadAgentIds.remove(agentId)
        let wm = max(localReadWatermarks[agentId] ?? 0, nowMs, agentsById[agentId]?.lastMessageAt ?? 0)
        localReadWatermarks[agentId] = wm
        guard let idx = agents.firstIndex(where: { $0.id == agentId }) else { return }
        guard agents[idx].hasUnread || agents[idx].unreadCount > 0 else { return }
        agents[idx].hasUnread = false
        agents[idx].unreadCount = 0
        agents[idx].lastViewedAt = max(agents[idx].lastViewedAt, wm)
        agentsById[agentId] = agents[idx]
        rebuildGroups()
    }

    public func toggleReadState(_ agent: AgentSummary) async throws {
        let group = HomeArrangement.groupFor(agent)
        if group == .unread || agent.hasUnread || agent.unreadCount > 0 {
            let now = Date().timeIntervalSince1970 * 1000
            explicitlyUnreadAgentIds.remove(agent.id)
            let wm = max(now, agent.lastMessageAt ?? 0)
            localReadWatermarks[agent.id] = max(localReadWatermarks[agent.id] ?? 0, wm)
            try await http.markAgentRead(id: agent.id)
            try? await http.markAgentViewed(id: agent.id)
            if let idx = agents.firstIndex(where: { $0.id == agent.id }) {
                agents[idx].hasUnread = false
                agents[idx].unreadCount = 0
                agents[idx].lastViewedAt = max(agents[idx].lastViewedAt, wm)
                agentsById[agent.id] = agents[idx]
                rebuildGroups()
            }
        } else {
            explicitlyUnreadAgentIds.insert(agent.id)
            localReadWatermarks.removeValue(forKey: agent.id)
            try await http.setAgentUnread(id: agent.id, unread: true)
            if let idx = agents.firstIndex(where: { $0.id == agent.id }) {
                agents[idx].hasUnread = true
                agents[idx].unreadCount = max(1, agents[idx].unreadCount)
                agentsById[agent.id] = agents[idx]
                rebuildGroups()
            }
        }
    }

    public func markAllAgentsRead() async throws {
        try await http.markAllAgentsRead()
        let now = Date().timeIntervalSince1970 * 1000
        explicitlyUnreadAgentIds.removeAll()
        for idx in agents.indices {
            let wm = max(now, agents[idx].lastMessageAt ?? 0)
            localReadWatermarks[agents[idx].id] = max(localReadWatermarks[agents[idx].id] ?? 0, wm)
            if agents[idx].hasUnread || agents[idx].unreadCount > 0 || agents[idx].lastViewedAt < wm {
                agents[idx].hasUnread = false
                agents[idx].unreadCount = 0
                agents[idx].lastViewedAt = max(agents[idx].lastViewedAt, wm)
                agentsById[agents[idx].id] = agents[idx]
            }
        }
        rebuildGroups()
    }

    public func toggleNotifications(_ agent: AgentSummary) async throws {
        let next = !agent.notifyOnUpdatesEnabled
        try await http.setAgentNotifyOnUpdates(id: agent.id, enabled: next)
        if let idx = agents.firstIndex(where: { $0.id == agent.id }) {
            agents[idx].notifyOnUpdatesEnabled = next
            agentsById[agent.id] = agents[idx]
        }
    }

    private func setAgentHidden(_ agentId: String, hidden: Bool) async throws {
        let idx = agents.firstIndex(where: { $0.id == agentId })
        let prevHidden = idx.map { agents[$0].isHiddenFromSidebar }
        if let idx {
            agents[idx].isHiddenFromSidebar = hidden
            agentsById[agentId] = agents[idx]
            rebuildGroups()
        }
        do {
            try await http.setAgentHiddenFromSidebar(id: agentId, hidden: hidden)
        } catch {
            if let idx = agents.firstIndex(where: { $0.id == agentId }), let prevHidden {
                agents[idx].isHiddenFromSidebar = prevHidden
                agentsById[agentId] = agents[idx]
                rebuildGroups()
            }
            throw error
        }
    }

    public func hideAgent(_ agentId: String) async throws {
        try await setAgentHidden(agentId, hidden: true)
    }

    public func unhideAgent(_ agentId: String) async throws {
        try await setAgentHidden(agentId, hidden: false)
    }

    private func isReconcilableDeleteError(_ error: Error) -> Bool {
        if let rokErr = error as? RokBotError {
            switch rokErr {
            case .network:
                return true
            case .httpStatus(let code, _):
                return code == 502 || code == 504 || code == 408
            default:
                return false
            }
        }
        let nsErr = error as NSError
        return nsErr.domain == NSURLErrorDomain
    }

    private func checkAgentStillExistsOnHost(_ agentId: String) async -> Bool? {
        if let first = try? await http.listAgents() {
            if !first.contains(where: { $0.id == agentId }) { return false }
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            if let second = try? await http.listAgents() {
                return second.contains(where: { $0.id == agentId })
            }
            return true
        }
        try? await Task.sleep(nanoseconds: 1_500_000_000)
        if let retry = try? await http.listAgents() {
            return retry.contains(where: { $0.id == agentId })
        }
        return nil
    }

    public func deleteAgent(_ agentId: String) async throws {
        let previousAgents = agents
        removeAgent(id: agentId)
        do {
            try await http.deleteAgents(ids: [agentId])
            if !hostId.isEmpty {
                await store.purgeAgentData(hostId: hostId, agentId: agentId)
            }
        } catch {
            if isReconcilableDeleteError(error), await checkAgentStillExistsOnHost(agentId) == false {
                if !hostId.isEmpty {
                    await store.purgeAgentData(hostId: hostId, agentId: agentId)
                }
                return
            }
            agents = previousAgents
            rebuildAgentsIndex()
            rebuildGroups()
            throw error
        }
    }

    public func createBot(name: String, title: String?, description: String?,
                          instructions: String? = nil,
                          avatarShape: String? = nil, avatarColor: String? = nil,
                          avatarStyle: String? = nil) async throws -> AgentSummary {
        let created = try await http.createAgent(
            name: name, title: title, description: description,
            instructions: instructions,
            avatarShape: avatarShape, avatarColor: avatarColor, avatarStyle: avatarStyle
        )
        upsertAgent(created)
        return created
    }

    public func loadBotTemplates() async -> [BotPersonaTemplate] {
        var merged = BotPersonaTemplate.builtInPresets
        if let remote = try? await http.listBotTemplates() {
            for item in remote where !merged.contains(where: { $0.id == item.id }) {
                merged.append(item)
            }
        }
        return merged
    }

    public func createBotFromTemplate(
        templateId: String,
        name: String?,
        title: String? = nil,
        instructions: String? = nil,
        avatarShape: String? = nil,
        avatarColor: String? = nil,
        avatarStyle: String? = nil
    ) async throws -> AgentSummary {
        let created = try await http.createAgentFromTemplate(
            templateId: templateId,
            name: name,
            title: title,
            instructions: instructions,
            avatarShape: avatarShape,
            avatarColor: avatarColor,
            avatarStyle: avatarStyle
        )
        upsertAgent(created)
        return created
    }

    public func createGroup(name: String?, memberIds: [String]) async throws -> AgentSummary {
        guard !memberIds.isEmpty, memberIds.count <= 6 else {
            throw RokBotError.validation(L10n.t("群聊成员数为 1–6 个 Bot", "Select 1 to 6 Bots"))
        }
        let created = try await http.createGroup(name: name, memberAgentIds: memberIds)
        upsertAgent(created)
        return created
    }

    public func search(query: String, continuation: String? = nil) async {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !q.isEmpty else {
            searchResults = []
            searchCoverage = nil
            searchContinuation = nil
            searchMatchedBots = []
            isSearching = false
            return
        }
        isSearching = true
        defer { isSearching = false }
        if let resp = try? await http.searchMessages(query: q, continuation: continuation) {
            if continuation != nil {
                searchResults = SearchScoring.dedupMessageHits(existing: searchResults, incoming: resp.resolvedMatches)
            } else {
                searchResults = resp.resolvedMatches
                searchMatchedBots = resp.bots
            }
            searchCoverage = resp.coverage
            searchContinuation = resp.effectiveContinuation
        }
    }

    public func searchMedia(query: String?, agentId: String? = nil, continuation: String? = nil) async {
        let q = query?.trimmingCharacters(in: .whitespacesAndNewlines)
        if let resp = try? await http.searchMedia(query: q, agentId: agentId, continuation: continuation) {
            if continuation != nil {
                searchMediaResults = SearchScoring.dedupFileHits(existing: searchMediaResults, incoming: resp.resolvedMatches)
            } else {
                searchMediaResults = resp.resolvedMatches
            }
            searchMediaCoverage = resp.coverage
            searchMediaContinuation = resp.effectiveContinuation
        }
    }

    public func agent(for id: String) -> AgentSummary? {
        agentsById[id]
    }

    public func memberAvatars(for group: AgentSummary) -> [AgentSummary] {
        group.memberIds.prefix(4).compactMap { agentsById[$0] }
    }

    public func groupMembers(for group: AgentSummary) -> [AgentSummary] {
        group.memberIds.compactMap { agentsById[$0] }
    }

    private func currentFilteredAgents() -> [AgentSummary] {
        if unreadFilter == .all {
            return agents
        }
        return agents.filter { HomeArrangement.matchesUnreadFilter($0, filter: unreadFilter) }
    }

    public private(set) var visibleBotsAppearanceVersion: Int = 0
    @ObservationIgnored private var _cachedVisibleBots: [AgentSummary] = []
    @ObservationIgnored private var _lastVisibleBotsAppearanceSig: Int = 0

    public func cachedVisibleBotsSnapshot() -> [AgentSummary] {
        if _cachedVisibleBots.isEmpty && !agents.isEmpty {
            updateVisibleBotsAppearanceSnapshot()
        }
        return _cachedVisibleBots
    }

    private func updateVisibleBotsAppearanceSnapshot() {
        let visible = agents.filter { !$0.isHiddenFromSidebar }
        var hasher = Hasher()
        hasher.combine(visible.count)
        for b in visible {
            hasher.combine(b.id)
            hasher.combine(b.name)
            hasher.combine(b.avatarUrl ?? "")
            hasher.combine(b.avatarVersion ?? "")
            hasher.combine(b.avatarColor ?? "")
            hasher.combine(b.avatarShape ?? "")
            hasher.combine(b.avatarDataUrl?.utf8.count ?? 0)
            hasher.combine(b.explicitAvatarStyle?.rawValue ?? "")
        }
        let sig = hasher.finalize()
        if sig != _lastVisibleBotsAppearanceSig || visible.count != _cachedVisibleBots.count {
            _lastVisibleBotsAppearanceSig = sig
            _cachedVisibleBots = visible
            visibleBotsAppearanceVersion &+= 1
        }
    }

    private func updateLiveActivityRevision() {
        var hasher = Hasher()
        for a in agents where a.isRunning || a.isComposingMessage || a.pendingAction != nil || a.awaitingUserResponse || a.activeProgress != nil {
            hasher.combine(a.id)
            hasher.combine(a.isRunning)
            hasher.combine(a.isComposingMessage)
            hasher.combine(a.awaitingUserResponse)
            hasher.combine(a.pendingAction?.kind.rawValue ?? "")
            hasher.combine(a.pendingAction?.entryId ?? "")
            hasher.combine(a.activeProgress?.currentStep ?? "")
            hasher.combine(a.activeProgress?.title ?? "")
            hasher.combine(a.activeProgress?.summary ?? "")
            hasher.combine(a.activeProgress?.open ?? 0)
            hasher.combine(a.activeProgress?.blocked ?? 0)
            hasher.combine(a.activeProgress?.pendingApprovals ?? 0)
        }
        let sig = hasher.finalize()
        if sig != lastLiveActivitySig {
            lastLiveActivitySig = sig
            liveActivitySyncRevision &+= 1
        }
    }

    private func rebuildSettingsDerivedCaches() {
        cachedPinnedAgentIds = settings.pinnedAgentIds
        cachedSidebarSections = settings.sidebarSections
        var sectionMap: [String: SidebarSection] = [:]
        for sec in cachedSidebarSections {
            for aid in sec.agentIds where sectionMap[aid] == nil {
                sectionMap[aid] = sec
            }
        }
        cachedSectionByAgentId = sectionMap
        cachedHiddenAgents = agents.filter { $0.isHiddenFromSidebar }
        let visibleById = Dictionary(
            agents.filter { !$0.isHiddenFromSidebar }.map { ($0.id, $0) },
            uniquingKeysWith: { first, _ in first }
        )
        cachedPinnedAgents = cachedPinnedAgentIds.compactMap { visibleById[$0] }
    }

    private func rebuildGroups() {
        rebuildSettingsDerivedCaches()
        updateVisibleBotsAppearanceSnapshot()
        updateLiveActivityRevision()
        let filteredAgents = currentFilteredAgents()
        if isGroupedArrangement {
            let pinnedSet = Set(cachedPinnedAgentIds)
            let unpinnedForGroups = filteredAgents.filter { !pinnedSet.contains($0.id) }
            cachedGroups = HomeArrangement.arrange(agents: unpinnedForGroups, pinnedIds: [])
            groupsDirty = false
            officialSectionsDirty = true
        } else {
            cachedOfficialSections = HomeArrangement.arrangeOfficial(
                agents: filteredAgents,
                pinnedIds: cachedPinnedAgentIds,
                sidebarSections: cachedSidebarSections
            )
            officialSectionsDirty = false
            groupsDirty = true
        }
        flatAgentsDirty = true
        arrangementRevision &+= 1
    }
}
