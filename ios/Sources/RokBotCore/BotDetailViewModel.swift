import Foundation
import os

@MainActor
@Observable
public final class BotDetailViewModel {
    public let agentId: String
    public private(set) var agent: AgentSummary?
    public private(set) var automations: [JSONValue] = []
    public private(set) var libraryFiles: [JSONValue] = []
    public private(set) var computerStatus: ForeverBoxStatus = ForeverBoxStatus(state: "stopped", vncUrl: nil)
    public private(set) var contextInfo: JSONValue?
    public private(set) var modelProfileName: String?
    public private(set) var modelProfileId: String?
    public private(set) var modelEffort: String = "default"
    public private(set) var modelSummary: ModelSummaryResponse? {
        get { session.modelSummary ?? localModelSummary }
        set { localModelSummary = newValue }
    }
    private var localModelSummary: ModelSummaryResponse?
    public private(set) var availableProfiles: [(id: String, name: String)] = []
    public private(set) var toolPermissions: BotToolPermissions
    public private(set) var installedConnectors: [InstalledConnector] = []
    public private(set) var skills: [JSONValue] = []
    public private(set) var memoryDocument: BotMemoryDocument = BotMemoryDocument()
    public private(set) var isLoadingMemory: Bool = false
    public private(set) var isSavingMemory: Bool = false
    public private(set) var memoryError: String? = nil
    public private(set) var routineRuns: [String: [RoutineRunRecord]] = [:]
    public private(set) var loadingRoutineRunsIds: Set<String> = []
    public private(set) var runningAutomationIds: Set<String> = []
    public private(set) var routineStatusBanners: [String: (isSuccess: Bool, message: String)] = [:]
    public private(set) var isLoading: Bool = false
    public private(set) var isEnsuringComputer: Bool = false

    private let session: AppSessionViewModel
    private let http: RokBotHTTPClient
    private let toggleQueue = RoutineToggleQueue()
    private nonisolated let deferredLoadTaskLock = OSAllocatedUnfairLock<Task<Void, Never>?>(initialState: nil)
    private var deferredLoadGeneration: UInt64 = 0

    public init(agentId: String, session: AppSessionViewModel) {
        self.agentId = agentId
        self.session = session
        self.http = session.http
        self.agent = session.home.agent(for: agentId)
        self.toolPermissions = BotToolPermissions(agentId: agentId)
    }

    deinit {
        let task = deferredLoadTaskLock.withLock { current -> Task<Void, Never>? in
            let existing = current
            current = nil
            return existing
        }
        task?.cancel()
    }

    public func cancelDeferredLoad() {
        deferredLoadGeneration &+= 1
        let task = deferredLoadTaskLock.withLock { current -> Task<Void, Never>? in
            let existing = current
            current = nil
            return existing
        }
        task?.cancel()
    }

    package var hasPendingDeferredLoadForTesting: Bool {
        deferredLoadTaskLock.withLock { $0 != nil }
    }

    package var deferredLoadDelayNanosecondsForTesting: UInt64 = 250_000_000

    public func load() async {
        cancelDeferredLoad()
        isLoading = true
        defer { isLoading = false }

        if let fresh = try? await http.getAgent(id: agentId) {
            agent = fresh
            session.home.upsertAgent(fresh)
        }
        async let boxTask = try? http.getForeverBoxStatus(id: agentId)
        async let ctxTask = try? http.getContextInspection(agentId: agentId, includeItems: true)
        async let autoTask = try? http.getAgentAutomations(id: agentId)
        async let modelSummaryTask = try? http.getModelSummary()
        async let permsTask = try? http.getBotToolPermissions(agentId: agentId)

        let (box, ctx, autos, modelSummaryResp, perms) = await (boxTask, ctxTask, autoTask, modelSummaryTask, permsTask)
        if let box { computerStatus = box }
        if let ctx { contextInfo = ctx }
        if let autos { automations = autos }
        if let perms { toolPermissions = perms }
        if let modelSummaryResp {
            localModelSummary = modelSummaryResp
            session.applyModelSummary(modelSummaryResp)
            availableProfiles = modelSummaryResp.profiles.map { ($0.id, $0.name) }
            let effective = modelSummaryResp.effectiveRoute(forAgent: agentId)
            modelProfileId = effective.isCustom ? effective.route?.profileId : nil
            modelEffort = effective.route?.effort ?? "default"
            modelProfileName = modelSummaryResp.profile(for: effective.route?.profileId)?.name ?? effective.route?.profileId
        }

        // Defer secondary below-the-fold fetches so initial sheet presentation stays silky smooth.
        cancelDeferredLoad()
        let targetAgentId = agentId
        let gen = deferredLoadGeneration
        let delayNs = deferredLoadDelayNanosecondsForTesting
        let task = Task { @MainActor [weak self] in
            if delayNs > 0 {
                try? await Task.sleep(nanoseconds: delayNs)
            }
            guard !Task.isCancelled, let self, self.agentId == targetAgentId, self.deferredLoadGeneration == gen else { return }
            async let filesTask = try? self.http.listLibraryFiles(agentId: targetAgentId)
            async let connsTask = try? self.http.getConnectors()
            async let skillsTask = try? self.http.getAgentSkills(agentId: targetAgentId)
            let (files, connsResp, skillsResp) = await (filesTask, connsTask, skillsTask)
            guard !Task.isCancelled, self.deferredLoadGeneration == gen else { return }
            if let files { self.libraryFiles = files }
            if let connsResp {
                let arr = connsResp["connectors"]?.array ?? connsResp["servers"]?.array ?? connsResp.array ?? []
                self.installedConnectors = arr.compactMap(InstalledConnector.init(json:))
            }
            if let skillsResp { self.skills = skillsResp }
            if self.deferredLoadGeneration == gen {
                self.deferredLoadTaskLock.withLock { current in
                    current = nil
                }
            }
        }
        deferredLoadTaskLock.withLock { $0 = task }
    }

    // MARK: - Status feedback

    /// Runs `work`, surfaces a success toast (when provided) and always surfaces failures,
    /// so every Bot Detail action gives the user visible feedback.
    @discardableResult
    private func perform<T>(success: String?, _ work: @MainActor () async throws -> T) async -> T? {
        do {
            let value = try await work()
            if let success { session.showToast(success) }
            return value
        } catch {
            session.showToast(error.localizedDescription)
            return nil
        }
    }

    public func updateProfile(name: String, title: String, description: String) async throws {
        do {
            if let updated = try await http.updateAgent(id: agentId, name: name, title: title, description: description) {
                agent = updated
                session.home.upsertAgent(updated)
            }
            session.showToast(L10n.t("已保存", "Saved"))
        } catch {
            session.showToast(error.localizedDescription)
            throw error
        }
    }

    public func toggleNotifications() async throws {
        guard let current = agent else { return }
        do {
            try await session.home.toggleNotifications(current)
            agent?.notifyOnUpdatesEnabled.toggle()
            let on = agent?.notifyOnUpdatesEnabled ?? false
            session.showToast(on ? L10n.t("已开启此 Bot 的通知", "Notifications on for this Bot")
                                 : L10n.t("已关闭此 Bot 的通知", "Notifications off for this Bot"))
        } catch {
            session.showToast(error.localizedDescription)
            throw error
        }
    }

    public func duplicate() async throws -> AgentSummary? {
        do {
            let dup = try await http.duplicateAgent(id: agentId)
            if let dup { session.home.upsertAgent(dup) }
            session.showToast(L10n.t("已复制 Bot", "Bot duplicated"))
            return dup
        } catch {
            session.showToast(error.localizedDescription)
            throw error
        }
    }

    public func deleteBot() async throws {
        do {
            try await session.home.deleteAgent(agentId)
            session.showToast(L10n.t("已删除 Bot", "Bot deleted"))
        } catch {
            session.showToast(error.localizedDescription)
            throw error
        }
    }

    public func generateAvatarDetailed(prompt: String) async throws -> AvatarGenerateResponse {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw RokBotError.validation(L10n.t("请输入头像描述", "Please enter an avatar prompt"))
        }
        return try await http.generateAvatarResponse(prompt: trimmed, agentId: agentId)
    }

    public func generateAvatarPreview(prompt: String) async throws -> String {
        let resp = try await generateAvatarDetailed(prompt: prompt)
        if let raw = resp.resolvedImageBase64, !raw.isEmpty {
            if let comma = raw.firstIndex(of: ",") {
                return String(raw[raw.index(after: comma)...])
            }
            return raw
        }
        if resp.isContentSafetyBlocked {
            throw RokBotError.validation(resp.errorMessage ?? L10n.t("描述未通过安全审核，请换个说法", "Prompt blocked by content safety"))
        }
        if resp.isModelRestricted {
            throw RokBotError.validation(resp.errorMessage ?? L10n.t("当前模型不支持生图，请切换支持生图的模型", "Current model does not support image generation"))
        }
        if let errMsg = resp.errorMessage, !errMsg.isEmpty {
            throw RokBotError.httpStatus(resp.parsedError?.providerStatusCode ?? 500, errMsg)
        }
        throw RokBotError.invalidResponse(L10n.t("头像生成失败", "Avatar generation failed"))
    }

    public func generateAvatar(prompt: String) async throws {
        session.showToast(L10n.t("正在生成头像…", "Generating avatar…"))
        do {
            let b64 = try await generateAvatarPreview(prompt: prompt)
            try await uploadAvatar(pngBase64: b64)
        } catch {
            session.showToast(error.localizedDescription)
            throw error
        }
    }

    public func uploadAvatar(pngBase64: String) async throws {
        do {
            if let updated = try await http.setAgentAvatarBytes(id: agentId, pngBase64: pngBase64) {
                agent = updated
                session.home.upsertAgent(updated)
            } else if let fresh = try? await http.getAgent(id: agentId) {
                agent = fresh
                session.home.upsertAgent(fresh)
            }
            session.showToast(L10n.t("头像已更新", "Avatar updated"))
        } catch {
            session.showToast(error.localizedDescription)
            throw error
        }
    }

    public func clearAvatar() async throws {
        do {
            if var updated = try await http.setAgentAvatarBytes(id: agentId, pngBase64: "") {
                if updated.avatarUrl?.isEmpty == true { updated.avatarUrl = nil }
                if updated.avatarDataUrl?.isEmpty == true { updated.avatarDataUrl = nil }
                agent = updated
                session.home.upsertAgent(updated)
            } else if var current = agent ?? session.home.agent(for: agentId) {
                current.avatarUrl = nil
                current.avatarDataUrl = nil
                current.avatarVersion = String((Int(current.avatarVersion ?? "") ?? 0) + 1)
                agent = current
                session.home.upsertAgent(current)
            }
            session.showToast(L10n.t("已恢复默认灵动头像", "Restored default living avatar"))
        } catch {
            session.showToast(error.localizedDescription)
            throw error
        }
    }

    public func updateGroupMembers(_ memberIds: [String]) async throws {
        do {
            if let updated = try await http.setGroupMembers(id: agentId, memberAgentIds: memberIds) {
                agent = updated
                session.home.upsertAgent(updated)
            }
            session.showToast(L10n.t("成员已更新", "Members updated"))
        } catch {
            session.showToast(error.localizedDescription)
            throw error
        }
    }

    public func ensureComputer() async -> ForeverBoxStatus? {
        isEnsuringComputer = true
        defer { isEnsuringComputer = false }
        if let status = try? await http.ensureForeverBox(id: agentId) {
            computerStatus = status
            return status
        }
        return nil
    }

    public func handBackComputer() async {
        try? await http.handBackForeverBox(id: agentId)
        if let status = try? await http.getForeverBoxStatus(id: agentId) {
            computerStatus = status
        }
    }

    public func compactContext() async {
        let ok: Void? = await perform(success: L10n.t("上下文已压缩", "Context compacted")) {
            _ = try await http.compactContext(agentId: agentId, force: true)
        }
        if ok != nil {
            contextInfo = try? await http.getContextInspection(agentId: agentId, includeItems: true)
        }
    }

    public func isTogglingAutomation(_ id: String) -> Bool {
        toggleQueue.isInFlight(id)
    }

    public func toggleAutomation(id: String, enabled: Bool) async {
        // Optimistic update on main actor immediately
        if let idx = automations.firstIndex(where: { $0["id"]?.text == id }),
           var obj = automations[idx].object {
            obj["enabled"] = .bool(enabled)
            automations[idx] = .object(obj)
        }
        let task = toggleQueue.enqueue(id: id) { [weak self] in
            guard let self else { return }
            do {
                try await self.http.setAgentAutomationEnabled(id: self.agentId, automationId: id, enabled: enabled)
                let msg = enabled ? L10n.t("例行任务已启用", "Routine enabled") : L10n.t("例行任务已暂停", "Routine paused")
                self.session.showToast(msg)
                self.routineStatusBanners[id] = (true, msg)
                if let fresh = try? await self.http.getAgentAutomations(id: self.agentId) {
                    self.automations = fresh
                }
            } catch {
                self.session.showToast(error.localizedDescription)
                self.routineStatusBanners[id] = (false, error.localizedDescription)
                if let fresh = try? await self.http.getAgentAutomations(id: self.agentId) {
                    self.automations = fresh
                }
            }
        }
        await task.value
    }

    public func runAutomationNow(id: String) async {
        guard !runningAutomationIds.contains(id) else { return }
        runningAutomationIds.insert(id)
        defer { runningAutomationIds.remove(id) }
        do {
            try await http.runAgentAutomationNow(id: agentId, automationId: id)
            let msg = L10n.t("已触发测试运行", "Test run triggered")
            session.showToast(msg)
            routineStatusBanners[id] = (true, msg)
            await loadAutomationRuns(id: id)
        } catch {
            session.showToast(error.localizedDescription)
            routineStatusBanners[id] = (false, error.localizedDescription)
        }
    }

    public func loadAutomationRuns(id: String, limit: Int = 10) async {
        loadingRoutineRunsIds.insert(id)
        defer { loadingRoutineRunsIds.remove(id) }
        let fetched = (try? await http.getAutomationRuns(id: agentId, automationId: id, limit: limit)) ?? []
        if !fetched.isEmpty {
            routineRuns[id] = Array(fetched.prefix(limit))
            return
        }
        // Fallback: inspect embedded runs array on the automation JSON object if present
        if let item = automations.first(where: { $0["id"]?.text == id }),
           let embedded = (item["recentRuns"]?.array ?? item["runs"]?.array) {
            routineRuns[id] = Array(embedded.compactMap(RoutineRunRecord.init(json:)).prefix(limit))
        } else {
            routineRuns[id] = []
        }
    }

    public func clearRoutineStatusBanner(id: String) {
        routineStatusBanners.removeValue(forKey: id)
    }

    public func loadMemory() async {
        isLoadingMemory = true
        memoryError = nil
        defer { isLoadingMemory = false }
        do {
            memoryDocument = try await http.getBotMemory(agentId: agentId)
        } catch {
            memoryError = error.localizedDescription
        }
    }

    public func saveMemory(content: String) async throws {
        isSavingMemory = true
        memoryError = nil
        defer { isSavingMemory = false }
        do {
            let updated = try await http.putBotMemory(agentId: agentId, content: content)
            memoryDocument = updated
            session.showToast(L10n.t("记忆已保存", "Memory saved"))
        } catch {
            memoryError = error.localizedDescription
            session.showToast(error.localizedDescription)
            throw error
        }
    }

    public func toggleMemoryLearnEnabled(_ enabled: Bool) async {
        await updateMemoryPolicy(learnEnabled: enabled)
    }

    public func updateMemoryPolicy(
        learnEnabled: Bool? = nil,
        sharedMemoryAccess: String? = nil,
        externalProviderEnabled: Bool? = nil
    ) async {
        do {
            let policy = try await http.updateAgentMemoryPolicy(
                agentId: agentId,
                learnEnabled: learnEnabled,
                sharedMemoryAccess: sharedMemoryAccess,
                externalProviderEnabled: externalProviderEnabled
            )
            memoryDocument.policy = policy
            memoryDocument.learnEnabled = policy.learnEnabled
            if learnEnabled != nil {
                session.showToast(
                    policy.learnEnabled
                        ? L10n.t("已开启自动记忆提炼", "Auto-extraction enabled")
                        : L10n.t("已关闭自动记忆提炼", "Auto-extraction paused")
                )
            } else {
                session.showToast(L10n.t("记忆策略已更新", "Memory policy updated"))
            }
        } catch {
            memoryError = error.localizedDescription
            session.showToast(error.localizedDescription)
        }
    }

    public func extractMemoryNow() async {
        isLoadingMemory = true
        memoryError = nil
        defer { isLoadingMemory = false }
        do {
            let res = try await http.extractAgentMemoryNow(agentId: agentId)
            memoryDocument = try await http.getBotMemory(agentId: agentId)
            session.showToast(
                L10n.t(
                    "提炼完成：+\(res.added)，替代 \(res.superseded)，强化 \(res.reinforced)",
                    "Extracted: +\(res.added), superseded \(res.superseded), reinforced \(res.reinforced)"
                )
            )
        } catch {
            memoryError = error.localizedDescription
            session.showToast(error.localizedDescription)
        }
    }

    public func runMemoryDream() async {
        isLoadingMemory = true
        memoryError = nil
        defer { isLoadingMemory = false }
        do {
            let res = try await http.runMemoryDream(agentId: agentId)
            memoryDocument = try await http.getBotMemory(agentId: agentId)
            session.showToast(
                L10n.t(
                    "整理完成：替代 \(res.superseded)，归档 \(res.archived)",
                    "Auto Dream: superseded \(res.superseded), archived \(res.archived)"
                )
            )
        } catch {
            memoryError = error.localizedDescription
            session.showToast(error.localizedDescription)
        }
    }

    public func toggleMemoryItemPin(_ item: BotMemoryItem) async {
        do {
            _ = try await http.updateMemoryItem(id: item.id, pinned: !item.pinned)
            memoryDocument = try await http.getBotMemory(agentId: agentId)
        } catch {
            memoryError = error.localizedDescription
        }
    }

    public func setMemoryItemStatus(_ item: BotMemoryItem, status: String) async {
        do {
            _ = try await http.updateMemoryItem(id: item.id, status: status)
            memoryDocument = try await http.getBotMemory(agentId: agentId)
        } catch {
            memoryError = error.localizedDescription
        }
    }

    public func deleteMemoryItem(_ item: BotMemoryItem) async {
        do {
            try await http.deleteMemoryItem(id: item.id)
            memoryDocument = try await http.getBotMemory(agentId: agentId)
        } catch {
            memoryError = error.localizedDescription
        }
    }

    @discardableResult
    public func createAutomation(
        name: String,
        prompt: String,
        cron: String,
        triggerType: String = "cron",
        enabled: Bool = true,
        timeZone: String? = nil,
        unattendedPolicy: String? = nil
    ) async -> JSONValue? {
        let created = await perform(success: L10n.t("例行任务已创建", "Routine created")) {
            try await http.createAgentAutomation(
                id: agentId,
                name: name,
                prompt: prompt,
                cron: cron,
                triggerType: triggerType,
                enabled: enabled,
                timeZone: timeZone,
                unattendedPolicy: unattendedPolicy
            )
        }
        automations = (try? await http.getAgentAutomations(id: agentId)) ?? automations
        if let id = created?["id"]?.text ?? created?["automation"]?["id"]?.text,
           let matched = automations.first(where: { $0["id"]?.text == id }) {
            return matched
        }
        return created?["automation"] ?? created
    }

    public func updateAutomation(
        id: String,
        name: String,
        prompt: String,
        cron: String,
        enabled: Bool,
        triggerType: String = "cron",
        timeZone: String? = nil,
        unattendedPolicy: String? = nil
    ) async {
        await perform(success: L10n.t("例行任务已保存", "Routine saved")) {
            try await http.updateAgentAutomation(
                id: agentId,
                automationId: id,
                name: name,
                prompt: prompt,
                cron: cron,
                enabled: enabled,
                triggerType: triggerType,
                timeZone: timeZone,
                unattendedPolicy: unattendedPolicy
            )
        }
        automations = (try? await http.getAgentAutomations(id: agentId)) ?? automations
    }

    public func fetchAutomationWebhookCredential(automationId: String) async throws -> JSONValue {
        let raw = try await http.getAutomationWebhookCredential(id: agentId, automationId: automationId)
        var obj = raw.object ?? [:]
        let relPath = raw["url"]?.text ?? raw["webhookUrl"]?.text ?? ""
        if !relPath.isEmpty, let abs = await http.resolveAbsoluteURL(pathOrUrl: relPath) {
            obj["resolvedUrl"] = .string(abs.absoluteString)
        }
        return .object(obj)
    }

    public func deleteAutomation(id: String) async {
        let ok: Void? = await perform(success: L10n.t("例行任务已删除", "Routine deleted")) {
            try await http.deleteAgentAutomation(id: agentId, automationId: id)
        }
        if ok != nil { automations.removeAll { $0["id"]?.text == id } }
    }

    public func setAvatarStyle(_ style: BotAvatarStyle) async {
        await perform(success: L10n.t("外观样式已更新", "Appearance updated")) {
            try await session.setAgentAvatarStyle(agentId: agentId, style: style)
        }
        agent = session.home.agent(for: agentId) ?? agent
    }

    public func patchAppearance(
        avatarStyle: BotAvatarStyle? = nil,
        avatarShape: String? = nil,
        avatarColor: String? = nil
    ) async {
        try? await saveAppearance(avatarStyle: avatarStyle, avatarShape: avatarShape, avatarColor: avatarColor)
    }

    public func saveAppearance(
        avatarStyle: BotAvatarStyle? = nil,
        avatarShape: String? = nil,
        avatarColor: String? = nil
    ) async throws {
        let normalizedShape = avatarShape.map { RokBotAvatarShapeCatalog.normalizeShapeKey($0) }
        let normalizedColor = avatarColor.flatMap { AvatarHelpers.canonicalColorId($0) ?? $0 }
        do {
            if let updated = try await http.patchAgentAppearance(
                id: agentId,
                avatarStyle: avatarStyle,
                avatarShape: normalizedShape,
                avatarColor: normalizedColor
            ) {
                agent = updated
                session.home.upsertAgent(updated)
            } else if var local = agent ?? session.home.agent(for: agentId) {
                if let avatarStyle {
                    local.avatarStyle = avatarStyle
                    local.explicitAvatarStyle = avatarStyle
                }
                if let normalizedShape { local.avatarShape = normalizedShape }
                if let normalizedColor { local.avatarColor = normalizedColor }
                agent = local
                session.home.upsertAgent(local)
            }
            session.showToast(L10n.t("外观已更新", "Appearance updated"))
        } catch {
            session.showToast(error.localizedDescription)
            throw error
        }
    }

    public func updateToolPermissions(_ updated: BotToolPermissions) async {
        toolPermissions = updated
        if let saved = await perform(success: L10n.t("权限已保存", "Permissions saved"), {
            try await http.putBotToolPermissions(agentId: agentId, permissions: updated)
        }) {
            toolPermissions = saved
        }
    }

    public func saveSkill(skillId: String?, name: String, content: String) async {
        let ok: JSONValue? = await perform(success: skillId == nil ? L10n.t("技能已创建", "Skill created") : L10n.t("技能已保存", "Skill saved")) {
            try await http.saveAgentSkill(agentId: agentId, skillId: skillId, name: name, content: content)
        }
        if ok != nil { skills = (try? await http.getAgentSkills(agentId: agentId)) ?? skills }
    }

    public func deleteSkill(skillId: String) async {
        let ok: Void? = await perform(success: L10n.t("技能已删除", "Skill deleted")) {
            try await http.deleteAgentSkill(agentId: agentId, skillId: skillId)
        }
        if ok != nil { skills.removeAll { $0["id"]?.text == skillId } }
    }

    public func loadSkillRevisions(skillId: String) async -> [JSONValue] {
        (try? await http.getSkillRevisions(agentId: agentId, skillId: skillId)) ?? []
    }

    public func restoreSkillRevision(skillId: String, revisionId: String) async {
        await perform(success: L10n.t("已恢复历史版本", "Revision restored")) {
            _ = try await http.restoreSkillRevision(agentId: agentId, skillId: skillId, revisionId: revisionId)
        }
        skills = (try? await http.getAgentSkills(agentId: agentId)) ?? skills
    }

    public func uploadFile(name: String, data: Data) async throws {
        do {
            _ = try await http.uploadLibraryFile(agentId: agentId, fileName: name, contentType: nil, data: data)
            libraryFiles = (try? await http.listLibraryFiles(agentId: agentId)) ?? libraryFiles
            session.showToast(L10n.t("已上传 \(name)", "Uploaded \(name)"))
        } catch {
            session.showToast(error.localizedDescription)
            throw error
        }
    }

    public func deleteFile(name: String) async throws {
        do {
            try await http.deleteLibraryFile(agentId: agentId, name: name)
            libraryFiles.removeAll { $0["name"]?.text == name }
            session.showToast(L10n.t("已删除 \(name)", "Deleted \(name)"))
        } catch {
            session.showToast(error.localizedDescription)
            throw error
        }
    }

    @discardableResult
    public func setBotModelRoute(profileId: String?, effort: String? = nil) async throws -> SetBotModelRouteResult {
        do {
            let result = try await session.switchBotModelRoute(
                agentId: agentId,
                profileId: profileId,
                effort: effort
            )
            localModelSummary = session.modelSummary
            if let summary = session.modelSummary {
                availableProfiles = summary.profiles.map { ($0.id, $0.name) }
                let effective = summary.effectiveRoute(forAgent: agentId)
                modelProfileId = effective.isCustom ? effective.route?.profileId : nil
                modelEffort = effective.route?.effort ?? "default"
                modelProfileName = summary.profile(for: effective.route?.profileId)?.name ?? effective.route?.profileId
            } else {
                modelProfileId = (profileId?.isEmpty == false) ? profileId : nil
                modelEffort = result.route?.effort ?? effort ?? "default"
                modelProfileName = availableProfiles.first(where: { $0.id == (result.route?.profileId ?? profileId) })?.name
                    ?? result.route?.profileId
                    ?? profileId
            }
            if result.isNextTurn {
                session.showToast(L10n.t("将在下一轮生效", "Applied for next turn"))
            } else if let modelProfileName, !modelProfileName.isEmpty {
                session.showToast(L10n.t("已切换至 \(modelProfileName)", "Switched to \(modelProfileName)"))
            } else {
                session.showToast(L10n.t("已使用主机默认模型", "Using host default"))
            }
            return result
        } catch {
            session.showToast(error.localizedDescription)
            throw error
        }
    }
}
