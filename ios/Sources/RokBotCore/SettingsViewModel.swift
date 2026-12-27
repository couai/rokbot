import Foundation

public struct UsageHourlyPoint: Sendable, Identifiable, Equatable {
    public var id: String
    public var label: String
    public var inputTokens: Double
    public var outputTokens: Double
}

public struct UsageSeriesRow: Sendable, Identifiable, Equatable {
    public var id: String { key }
    public var key: String
    public var label: String
    public var totalTokens: Int64
    public var totalCostUsd: Double
    public var totalRequests: Int64
}

public struct UsageBucketPoint: Sendable, Identifiable, Equatable {
    public var id: String
    public var label: String
    public var totalTokens: Int64
    public var totalCostUsd: Double
    public var totalRequests: Int64
    public var byModel: [String: Int64]
    public var byKind: [String: Int64]
}

public struct UsageAgentRow: Sendable, Identifiable, Equatable {
    public var id: String { agentId }
    public var agentId: String
    public var agentName: String
    public var tokens: Int64
    public var costUsd: Double
    public var requests: Int64
}

public struct UsageReportState: Sendable, Equatable {
    public var tokens: Int64 = 0
    public var inputTokens: Int64 = 0
    public var outputTokens: Int64 = 0
    public var costUsd: Double = 0
    public var requests: Int64 = 0
    public var prevTokens: Int64?
    public var prevCostUsd: Double?
    public var prevRequests: Int64?
    public var scopeUsed: String = "self"
    public var canViewAllUsers: Bool = false
    public var usedLegacyFallback: Bool = false
    public var models: [UsageSeriesRow] = []
    public var kinds: [UsageSeriesRow] = []
    public var buckets: [UsageBucketPoint] = []
    public var agents: [UsageAgentRow] = []

    public init() {}

    public func toCSV() -> String {
        var out = "bucket,tokens,cost_usd,requests\n"
        for b in buckets {
            let escaped = b.label.replacingOccurrences(of: "\"", with: "\"\"")
            out += "\"\(escaped)\",\(b.totalTokens),\(String(format: "%.6f", b.totalCostUsd)),\(b.totalRequests)\n"
        }
        return out
    }
}

public enum UsageReportParser {
    public static func parse(_ root: JSONValue, requestedScope: String, usedLegacyFallback: Bool) -> UsageReportState {
        let summaryObj = root["totals"]?.object ?? root["summary"]?.object ?? root.object ?? [:]
        let prevObj = root["previousTotals"]?.object ?? root["previousSummary"]?.object ?? root["previous"]?.object
        let dimsObj = root["dimensions"]?.object

        let inputTokens = int64Of(summaryObj, keys: ["inputTokens", "input"]) ?? 0
        let outputTokens = int64Of(summaryObj, keys: ["outputTokens", "output"]) ?? 0
        let tokens = int64Of(summaryObj, keys: ["totalTokens", "total", "tokens"]) ?? (inputTokens + outputTokens)
        let costUsd = doubleOf(summaryObj, keys: ["costUsd", "totalCostUsd", "cost"]) ?? 0
        let requests = int64Of(summaryObj, keys: ["requests", "requestCount", "count"]) ?? 0

        let models = parseSeries(dimsObj?["model"] ?? root["byModel"] ?? root["models"] ?? root["series"], defaultLabel: "model")
        let kinds = parseSeries(dimsObj?["kind"] ?? root["byKind"] ?? root["byType"] ?? root["categories"], defaultLabel: "chat")
        let buckets = parseBuckets(root["buckets"] ?? root["daily"] ?? root["points"])
        let agents = parseAgents(dimsObj?["agent"] ?? root["byAgent"] ?? root["agents"])

        var state = UsageReportState()
        state.tokens = tokens
        state.inputTokens = inputTokens
        state.outputTokens = outputTokens
        state.costUsd = costUsd
        state.requests = requests
        state.prevTokens = prevObj.flatMap { int64Of($0, keys: ["totalTokens", "total", "tokens"]) }
        state.prevCostUsd = prevObj.flatMap { doubleOf($0, keys: ["costUsd", "totalCostUsd", "cost"]) }
        state.prevRequests = prevObj.flatMap { int64Of($0, keys: ["requests", "requestCount", "count"]) }
        state.scopeUsed = root["scope"]?.text ?? requestedScope
        state.canViewAllUsers = root["canViewAllUsers"]?.bool ?? false
        state.usedLegacyFallback = usedLegacyFallback
        state.models = models
        state.kinds = kinds
        state.buckets = buckets
        state.agents = agents
        return state
    }

    private static func parseSeries(_ val: JSONValue?, defaultLabel: String) -> [UsageSeriesRow] {
        guard let val else { return [] }
        if let arr = val.array {
            return arr.compactMap { item -> UsageSeriesRow? in
                guard let obj = item.object else { return nil }
                let key = stringOf(obj, keys: ["key", "id", "model", "kind", "name"]) ?? defaultLabel
                let label = stringOf(obj, keys: ["label", "name", "model", "kind", "key"]) ?? key
                return UsageSeriesRow(
                    key: key,
                    label: label,
                    totalTokens: int64Of(obj, keys: ["totalTokens", "total", "tokens"]) ?? 0,
                    totalCostUsd: doubleOf(obj, keys: ["costUsd", "totalCostUsd", "cost"]) ?? 0,
                    totalRequests: int64Of(obj, keys: ["requests", "requestCount", "count"]) ?? 0
                )
            }.sorted { $0.totalTokens > $1.totalTokens }
        }
        if let dict = val.object {
            return dict.compactMap { k, v -> UsageSeriesRow? in
                if let obj = v.object {
                    return UsageSeriesRow(
                        key: k,
                        label: stringOf(obj, keys: ["label", "name"]) ?? k,
                        totalTokens: int64Of(obj, keys: ["totalTokens", "total", "tokens"]) ?? 0,
                        totalCostUsd: doubleOf(obj, keys: ["costUsd", "totalCostUsd", "cost"]) ?? 0,
                        totalRequests: int64Of(obj, keys: ["requests", "requestCount", "count"]) ?? 0
                    )
                }
                if let d = v.double {
                    return UsageSeriesRow(key: k, label: k, totalTokens: Int64(d), totalCostUsd: 0, totalRequests: 0)
                }
                return nil
            }.sorted { $0.totalTokens > $1.totalTokens }
        }
        return []
    }

    private static func parseBuckets(_ val: JSONValue?) -> [UsageBucketPoint] {
        guard let arr = val?.array else { return [] }
        return arr.enumerated().compactMap { idx, item -> UsageBucketPoint? in
            guard let obj = item.object else { return nil }
            let label = stringOf(obj, keys: ["label", "date", "start", "bucket", "day", "hour"]) ?? "\(idx)"
            let byModel = parseCountMap(obj["byModel"] ?? obj["models"])
            let byKind = parseCountMap(obj["byKind"] ?? obj["kinds"] ?? obj["byType"])
            let totalTokens = int64Of(obj, keys: ["totalTokens", "total", "tokens"]) ?? byModel.values.reduce(0, +)
            return UsageBucketPoint(
                id: "\(idx)-\(label)",
                label: label,
                totalTokens: totalTokens,
                totalCostUsd: doubleOf(obj, keys: ["costUsd", "totalCostUsd", "cost"]) ?? 0,
                totalRequests: int64Of(obj, keys: ["requests", "requestCount", "count"]) ?? 0,
                byModel: byModel,
                byKind: byKind
            )
        }
    }

    private static func parseAgents(_ val: JSONValue?) -> [UsageAgentRow] {
        guard let arr = val?.array else { return [] }
        return arr.compactMap { item -> UsageAgentRow? in
            guard let obj = item.object else { return nil }
            let id = stringOf(obj, keys: ["agentId", "id", "key"]) ?? ""
            let name = stringOf(obj, keys: ["agentName", "label", "name", "displayName", "key"]) ?? id
            return UsageAgentRow(
                agentId: id,
                agentName: name,
                tokens: int64Of(obj, keys: ["totalTokens", "total", "tokens"]) ?? 0,
                costUsd: doubleOf(obj, keys: ["costUsd", "totalCostUsd", "cost"]) ?? 0,
                requests: int64Of(obj, keys: ["requests", "requestCount", "count"]) ?? 0
            )
        }.sorted { $0.tokens > $1.tokens }
    }

    private static func parseCountMap(_ val: JSONValue?) -> [String: Int64] {
        guard let val else { return [:] }
        var out: [String: Int64] = [:]
        if let arr = val.array {
            for item in arr {
                guard let obj = item.object,
                      let key = stringOf(obj, keys: ["model", "key", "kind", "label", "name"]),
                      let count = int64Of(obj, keys: ["totalTokens", "total", "tokens", "count"]),
                      count > 0 else { continue }
                out[key] = count
            }
            return out
        }
        if let dict = val.object {
            for (k, v) in dict {
                let count: Int64
                if let obj = v.object {
                    count = int64Of(obj, keys: ["totalTokens", "total", "tokens", "count"]) ?? 0
                } else if let d = v.double {
                    count = Int64(d)
                } else {
                    count = 0
                }
                if count > 0 { out[k] = count }
            }
        }
        return out
    }

    private static func stringOf(_ obj: [String: JSONValue], keys: [String]) -> String? {
        for k in keys {
            if let t = obj[k]?.text, !t.isEmpty { return t }
        }
        return nil
    }

    private static func int64Of(_ obj: [String: JSONValue], keys: [String]) -> Int64? {
        for k in keys {
            if let i = obj[k]?.int { return Int64(i) }
            if let d = obj[k]?.double { return Int64(d) }
        }
        return nil
    }

    private static func doubleOf(_ obj: [String: JSONValue], keys: [String]) -> Double? {
        for k in keys {
            if let d = obj[k]?.double { return d }
            if let i = obj[k]?.int { return Double(i) }
        }
        return nil
    }
}

@MainActor
@Observable
public final class SettingsViewModel {
    public private(set) var hostSettings: HostSettings = HostSettings()
    public private(set) var profileName: String = ""
    public private(set) var profileAvatarDataUrl: String?
    public private(set) var notificationFrequency: String = "every-reply"
    public private(set) var notificationSettings: NotificationSettings = NotificationSettings()
    public private(set) var devices: [DeviceInfo] = []
    public private(set) var canConfigureModel: Bool = false
    public private(set) var modelSummary: ModelSummaryResponse? {
        get { session.modelSummary ?? localModelSummary }
        set { localModelSummary = newValue }
    }
    private var localModelSummary: ModelSummaryResponse?
    public private(set) var modelConfig: JSONValue?
    public private(set) var usageSummary: JSONValue?
    public private(set) var usagePoints: [UsageHourlyPoint] = []
    public private(set) var usageReport: UsageReportState?
    public private(set) var computers: [JSONValue] = []
    public private(set) var pluginsByMachine: [JSONValue] = []
    public private(set) var marketplaceItems: [JSONValue] = []
    public private(set) var connectors: [JSONValue] = []
    public private(set) var suggestionSettings: JSONValue?
    public private(set) var parsedSuggestionSettings: SuggestionSettings = SuggestionSettings()
    public private(set) var quickPhrases: [JSONValue] = []
    public private(set) var quickPhraseItems: [QuickPhrase] = []
    public private(set) var contextOverview: [JSONValue] = []
    public private(set) var localStatus: JSONValue?
    public private(set) var isLoading: Bool = false
    public private(set) var refreshingOAuthProfileIds: Set<String> = []

    public var botColorInChat: Bool { session.botColorInChat }
    public var hapticsEnabled: Bool { session.hapticsEnabled }

    private let session: AppSessionViewModel
    private let http: RokBotHTTPClient

    public init(session: AppSessionViewModel) {
        self.session = session
        self.http = session.http
        self.hostSettings = session.home.settings
        self.profileName = session.profileDisplayName ?? session.hostProfile?.user?.displayName ?? "RokBot User"
        self.profileAvatarDataUrl = session.profileAvatarDataUrl
    }

    public func loadMain() async {
        isLoading = true
        defer { isLoading = false }
        async let hs = try? http.getHostSettings()
        async let st = try? http.getLocalStatus()
        async let prof = try? http.getProfile()
        async let ns = try? http.getNotificationSettings()

        let (settings, status, profile, notif) = await (hs, st, prof, ns)
        if let settings {
            hostSettings = settings
            session.home.updateSettings(settings)
        }
        if let status {
            localStatus = status
            canConfigureModel = status["canConfigureModel"]?.bool ?? false
        }
        if let profile {
            profileName = profile["displayName"]?.text ?? profileName
            profileAvatarDataUrl = profile["avatarDataUrl"]?.text
        }
        if let notif {
            let parsed = NotificationSettings(json: notif)
            notificationSettings = parsed
            notificationFrequency = parsed.frequency
        }
    }

    public func setAutoTimeZone(_ auto: Bool) async {
        let tz = TimeZone.current.identifier
        if let updated = try? await http.setHostSettings([
            "userTimeZoneOverride": .bool(!auto),
            "userTimeZone": .string(tz),
        ]) {
            hostSettings = updated
            session.home.updateSettings(updated)
        }
    }

    public func setTimeZone(_ identifier: String) async {
        if let updated = try? await http.setHostSettings([
            "userTimeZoneOverride": .bool(true),
            "userTimeZone": .string(identifier),
        ]) {
            hostSettings = updated
        }
    }

    public func setNotificationsEnabled(_ enabled: Bool) async {
        if let updated = try? await http.setHostSettings([
            "notifications": .object(["isEnabled": .bool(enabled)]),
        ]) {
            hostSettings = updated
        }
    }

    public func setAutoReviewEnabled(_ enabled: Bool) async {
        var auto = hostSettings.raw["autoReviewInstructions"]?.object ?? [:]
        auto["isEnabled"] = .bool(enabled)
        if let updated = try? await http.setHostSettings(["autoReviewInstructions": .object(auto)]) {
            hostSettings = updated
        }
    }

    public func setLocalToolPermission(_ mode: String) async {
        if let updated = try? await http.setHostSettings(["localToolPermission": .string(mode)]) {
            hostSettings = updated
        }
    }

    public func setComputerLocalToolPermission(computerId: String, mode: String) async throws {
        let updated = try await http.setHostSettings([
            "localToolPermission": .string(mode),
            "localToolPermissionMachineId": .string(computerId),
        ])
        hostSettings = updated
        await loadComputers()
    }

    public func setHighRiskCommandApprovalEnabled(_ enabled: Bool) async {
        if let updated = try? await http.setHostSettings(["highRiskCommandApprovalEnabled": .bool(enabled)]) {
            hostSettings = updated
        }
    }

    public func setNotificationFrequency(_ freq: String) async {
        await updateNotificationSettings(frequency: freq)
    }

    public func updateNotificationSettings(
        frequency: String? = nil,
        sound: String? = nil,
        playSound: Bool? = nil
    ) async {
        if let updated = try? await http.updateNotificationSettings(
            frequency: frequency,
            sound: sound,
            playSound: playSound
        ) {
            notificationSettings = updated
            notificationFrequency = updated.frequency
        }
    }

    public func setBotColorInChat(_ enabled: Bool) {
        session.setBotColorInChat(enabled)
    }

    public func setHapticsEnabled(_ enabled: Bool) {
        session.setHapticsEnabled(enabled)
    }

    public func saveProfile(displayName: String) async throws {
        try await updateProfile(displayName: displayName, avatarDataUrl: profileAvatarDataUrl, includeAvatarNull: false)
    }

    public func updateProfile(
        displayName: String? = nil,
        avatarDataUrl: String? = nil,
        includeAvatarNull: Bool = false
    ) async throws {
        let res = try await http.updateProfile(
            displayName: displayName,
            avatarDataUrl: avatarDataUrl,
            includeAvatarNull: includeAvatarNull
        )
        if !res.displayName.isEmpty {
            profileName = res.displayName
        } else if let displayName {
            profileName = displayName
        }
        profileAvatarDataUrl = includeAvatarNull ? nil : (res.avatarDataUrl ?? avatarDataUrl ?? profileAvatarDataUrl)
        session.updateCachedProfile(displayName: profileName, avatarDataUrl: profileAvatarDataUrl)
    }

    public func deleteProfileAvatar() async throws {
        let res = try await http.deleteProfileAvatar()
        if !res.displayName.isEmpty {
            profileName = res.displayName
        }
        profileAvatarDataUrl = nil
        session.updateCachedProfile(displayName: profileName, avatarDataUrl: nil)
    }

    public func changePassword(
        currentPassword: String,
        newPassword: String,
        revokeOtherDevices: Bool = false
    ) async throws -> ChangePasswordResponse {
        try await http.changePassword(
            currentPassword: currentPassword,
            newPassword: newPassword,
            revokeOtherDevices: revokeOtherDevices
        )
    }

    public func loadMyDevices() async {
        if let list = try? await http.listMyDevices() {
            devices = list
        }
    }

    public func revokeMyDevice(id: String) async throws {
        try await http.revokeMyDevice(deviceId: id)
        devices.removeAll { $0.id == id }
    }

    public func loadUsage(period: String) async {
        let resp = try? await http.getUsage(period: period)
        usageSummary = resp
        var pts: [UsageHourlyPoint] = []
        let periodBuckets: [JSONValue]? = resp?["periods"]?.array?
            .first(where: { $0["id"]?.text == period })?["buckets"]?.array
        let fallbackBuckets: [JSONValue]? = resp?["buckets"]?.array ?? resp?["series"]?.array ?? resp?["periods"]?.array
        if let arr = periodBuckets ?? fallbackBuckets {
            for (idx, item) in arr.enumerated() {
                let rawLabel = item["label"]?.text ?? item["start"]?.text
                let label = rawLabel ?? item["date"]?.text ?? item["hour"]?.text ?? "\(idx)"
                let inp = item["input"]?.double ?? item["inputTokens"]?.double ?? 0
                let out = item["output"]?.double ?? item["outputTokens"]?.double ?? 0
                pts.append(UsageHourlyPoint(id: "\(idx)-\(label)", label: label, inputTokens: inp, outputTokens: out))
            }
        }
        usagePoints = pts
        if let resp {
            usageReport = UsageReportParser.parse(resp, requestedScope: "self", usedLegacyFallback: true)
        }
    }

    public func fetchUsageReport(range: String, scope: String, agentId: String? = nil) async throws -> UsageReportState {
        do {
            let json = try await http.getUsageReport(range: range, scope: scope, agentId: agentId)
            let parsed = UsageReportParser.parse(json, requestedScope: scope, usedLegacyFallback: false)
            usageReport = parsed
            return parsed
        } catch let err as RokBotError where err.statusCode == 404 {
            let legacy = try await http.getUsage(period: range)
            let parsed = UsageReportParser.parse(legacy, requestedScope: scope, usedLegacyFallback: true)
            usageReport = parsed
            return parsed
        }
    }

    public func loadModels(adminPassword: String? = nil) async throws {
        if let adminPassword {
            await http.setAdminPassword(adminPassword)
        }
        if let summary = try? await http.getModelSummary(), summary.ok {
            localModelSummary = summary
            session.applyModelSummary(summary)
            canConfigureModel = summary.canEditDefaultRoute
            if summary.canEditDefaultRoute {
                modelConfig = try? await http.getModelConfig()
            } else {
                modelConfig = nil
            }
            return
        }
        let resp = try await http.getModelConfig()
        modelConfig = resp
        canConfigureModel = resp["canConfigureModel"]?.bool ?? false
    }

    public func testModel(profileId: String?) async throws -> String {
        let res = try await http.testModelConfig(profileId: profileId)
        let ms = res["latencyMs"]?.int ?? 0
        return res["reply"]?.text ?? res["message"]?.text ?? "OK (\(ms) ms)"
    }

    public func forceModelReload() async throws {
        _ = try await http.forceModelReload()
        try await loadModels()
    }

    @discardableResult
    public func refreshModelOAuth(profileId: String, providerId: String? = nil) async throws -> JSONValue {
        refreshingOAuthProfileIds.insert(profileId)
        defer { refreshingOAuthProfileIds.remove(profileId) }
        let res = try await http.refreshModelOAuth(profileId: profileId, providerId: providerId)
        try await loadModels()
        return res
    }

    @discardableResult
    public func setDefaultModelRoute(profileId: String?, effort: String? = nil) async throws -> SetDefaultModelRouteResult {
        if let summary = localModelSummary, summary.ok {
            let result = try await session.switchDefaultModelRoute(profileId: profileId, effort: effort)
            localModelSummary = session.modelSummary
            return result
        }
        if let profileId, !profileId.isEmpty, var cfg = modelConfig?["config"]?.object {
            var route = cfg["defaultRoute"]?.object ?? [:]
            route["profileId"] = .string(profileId)
            if let effort, !effort.isEmpty {
                route["effort"] = .string(effort)
            } else if route["effort"] == nil {
                route["effort"] = .string("default")
            }
            if route["fallbacks"] == nil {
                route["fallbacks"] = .array([])
            }
            let updatedRoute = ModelRoute(json: .object(route))
            cfg["defaultRoute"] = .object(route)
            modelConfig = try await http.putModelConfig(.object(cfg))
            return SetDefaultModelRouteResult(ok: true, defaultRoute: updatedRoute, revision: "")
        }
        let result = try await session.switchDefaultModelRoute(profileId: profileId, effort: effort)
        localModelSummary = session.modelSummary
        return result
    }

    public var configuredProviders: [HostModelProviderInfo] {
        guard let rawProvs = modelConfig?["config"]?["providers"]?.array else { return [] }
        return rawProvs.compactMap { el in
            guard let id = el["id"]?.text, !id.isEmpty else { return nil }
            let name = el["name"]?.text ?? id
            let baseUrl = el["baseUrl"]?.text ?? ""
            return HostModelProviderInfo(id: id, name: name, baseUrl: baseUrl)
        }
    }

    public var scenarioRoutes: [String: ModelRoute] {
        guard let rawObj = modelConfig?["config"]?["scenarioRoutes"]?.object else { return [:] }
        var out: [String: ModelRoute] = [:]
        for (k, v) in rawObj {
            if let route = ModelRoute(json: v) {
                out[k] = route
            }
        }
        return out
    }

    public func fetchCatalogModels(providerId: String) async -> [HostModelCatalogItem] {
        guard !providerId.isEmpty,
              let resp = try? await http.fetchModelCatalog(providerId: providerId),
              let arr = resp["models"]?.array else { return [] }
        var seen = Set<String>()
        var out: [HostModelCatalogItem] = []
        for el in arr {
            if let id = el.text?.trimmingCharacters(in: .whitespacesAndNewlines), !id.isEmpty, !seen.contains(id) {
                seen.insert(id)
                out.append(HostModelCatalogItem(id: id))
            } else if let obj = el.object {
                let id = (obj["id"]?.text ?? obj["model"]?.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let modality = obj["modality"]?.text ?? "chat"
                let hidden = obj["hidden"]?.bool ?? false
                guard !id.isEmpty, modality == "chat", !hidden, !seen.contains(id) else { continue }
                seen.insert(id)
                let name = obj["displayName"]?.text ?? obj["name"]?.text ?? id
                let ctx = obj["contextWindowTokens"]?.int ?? 128_000
                out.append(HostModelCatalogItem(id: id, displayName: name, contextWindowTokens: ctx, modality: modality))
            }
        }
        return out
    }

    public func setScenarioModelRoute(scenarioKey: String, profileId: String?, effort: String = "default") async throws {
        var rawResp = modelConfig
        if rawResp == nil {
            rawResp = try? await http.getModelConfig()
        }
        guard let unwrapped = rawResp,
              var cfg = unwrapped["config"]?.object else {
            throw RokBotError.httpStatus(400, L10n.t("无法读取模型配置", "Could not load model config"))
        }
        var nextScenarios = cfg["scenarioRoutes"]?.object ?? [:]
        if let profileId, !profileId.isEmpty {
            nextScenarios[scenarioKey] = .object([
                "profileId": .string(profileId),
                "effort": .string(effort.isEmpty ? "default" : effort)
            ])
        } else {
            nextScenarios.removeValue(forKey: scenarioKey)
        }
        cfg["scenarioRoutes"] = .object(nextScenarios)
        modelConfig = try await http.putModelConfig(.object(cfg))
    }

    public func enableCustomModelProfile(
        providerId: String,
        modelId: String,
        displayName: String? = nil,
        contextWindowTokens: Int = 128_000
    ) async throws -> String? {
        let cleanModel = modelId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanModel.isEmpty, !providerId.isEmpty else { return nil }
        var rawResp = modelConfig
        if rawResp == nil {
            rawResp = try? await http.getModelConfig()
        }
        guard let unwrapped = rawResp,
              var cfg = unwrapped["config"]?.object else {
            return nil
        }
        var profiles = cfg["profiles"]?.array ?? []
        var existingIds = Set<String>()
        for item in profiles {
            if let pid = item["id"]?.text, !pid.isEmpty {
                existingIds.insert(pid)
            }
            if item["providerId"]?.text == providerId && item["model"]?.text == cleanModel {
                return item["id"]?.text
            }
        }
        let slug = cleanModel.lowercased()
            .replacingOccurrences(of: "[^a-z0-9]+", with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        let baseSlug = String((slug.isEmpty ? "model" : slug).prefix(40))
        var newId = "prof-\(baseSlug)"
        var suffix = 2
        while existingIds.contains(newId) {
            newId = "prof-\(baseSlug)-\(suffix)"
            suffix += 1
        }
        let finalName = (displayName?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 } ?? cleanModel
        profiles.append(.object([
            "id": .string(newId),
            "name": .string(finalName),
            "providerId": .string(providerId),
            "model": .string(cleanModel),
            "contextWindowTokens": .number(Double(max(1_000, contextWindowTokens))),
            "efforts": .array([.string("default"), .string("low"), .string("medium"), .string("high")])
        ]))
        cfg["profiles"] = .array(profiles)
        modelConfig = try await http.putModelConfig(.object(cfg))
        try? await loadModels()
        return newId
    }

    public func loadComputers() async {
        let resp = try? await http.getComputers()
        computers = resp?["computers"]?.array ?? []
    }

    public func loadPlugins() async {
        async let p = try? http.getPlugins()
        async let m = try? http.searchMarketplace(query: "")
        let (pluginsResp, marketResp) = await (p, m)
        pluginsByMachine = pluginsResp?["machines"]?.array ?? []
        marketplaceItems = marketResp?["items"]?.array ?? []
    }

    public func togglePlugin(machineId: String?, pluginId: String, enabled: Bool) async {
        try? await http.togglePlugin(machineId: machineId, pluginId: pluginId, enabled: enabled)
        await loadPlugins()
    }

    public func installPlugin(pluginId: String) async {
        try? await http.installPlugin(machineId: nil, pluginId: pluginId)
        await loadPlugins()
    }

    public func loadConnectors() async {
        let resp = try? await http.getConnectors()
        connectors = resp?["connectors"]?.array ?? resp?["servers"]?.array ?? resp?.array ?? []
    }

    public func loadSuggestionsConfig() async {
        if let resp = try? await http.getSuggestionSettings() {
            suggestionSettings = resp
            let parsed = SuggestionSettings(json: resp)
            parsedSuggestionSettings = parsed
            quickPhrases = resp["quickPhrases"]?.array ?? []
            quickPhraseItems = parsed.quickPhrases
        }
    }

    public func updateSuggestionSettings(
        enabled: Bool? = nil,
        aiEnabled: Bool? = nil,
        completionEnabled: Bool? = nil,
        learningEnabled: Bool? = nil,
        localCompletionEnabled: Bool? = nil
    ) async {
        if let updated = try? await http.updateSuggestionSettings(
            enabled: enabled,
            aiEnabled: aiEnabled,
            completionEnabled: completionEnabled,
            learningEnabled: learningEnabled,
            localCompletionEnabled: localCompletionEnabled
        ) {
            parsedSuggestionSettings = updated
            quickPhraseItems = updated.quickPhrases
            if let freshRaw = try? await http.getSuggestionSettings() {
                suggestionSettings = freshRaw
                quickPhrases = freshRaw["quickPhrases"]?.array ?? []
            }
        }
    }

    public func addPhrase(_ text: String) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if let res = try? await http.addQuickPhrase(text: trimmed) {
            quickPhrases = res["quickPhrases"]?.array ?? quickPhrases
            let parsed = QuickPhrasesResponse(json: res)
            if !parsed.quickPhrases.isEmpty {
                quickPhraseItems = parsed.quickPhrases
                parsedSuggestionSettings.quickPhrases = parsed.quickPhrases
            }
        }
    }

    public func updatePhrase(id: String, text: String) async {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if let res = try? await http.updateQuickPhrase(id: id, text: trimmed) {
            quickPhraseItems = res.quickPhrases
            parsedSuggestionSettings.quickPhrases = res.quickPhrases
            quickPhrases = res.quickPhrases.map { .object(["id": .string($0.id), "text": .string($0.text)]) }
        }
    }

    public func deletePhrase(id: String) async {
        if let res = try? await http.deleteQuickPhrase(id: id) {
            quickPhrases = res["quickPhrases"]?.array ?? quickPhrases
            let parsed = QuickPhrasesResponse(json: res)
            quickPhraseItems = parsed.quickPhrases
            parsedSuggestionSettings.quickPhrases = parsed.quickPhrases
        }
    }

    public func reorderPhrases(ids: [String]) async {
        if let res = try? await http.reorderQuickPhrases(ids: ids) {
            quickPhraseItems = res.quickPhrases
            parsedSuggestionSettings.quickPhrases = res.quickPhrases
            quickPhrases = res.quickPhrases.map { .object(["id": .string($0.id), "text": .string($0.text)]) }
        }
    }

    public func clearSuggestionHabits() async throws {
        try await http.clearSuggestionHabits()
    }

    public func loadContextOverview() async {
        let res = try? await http.getJSON("/local/context/overview")
        contextOverview = res?["items"]?.array ?? []
    }
}
