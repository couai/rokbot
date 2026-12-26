import Foundation

public enum HostModelFilterScope: Hashable, Sendable {
    case all
    case favorites
    case provider(String)
}

public struct HostModelProviderInfo: Sendable, Hashable, Identifiable {
    public let id: String
    public let name: String
    public let baseUrl: String
    public let oauthProviderId: String

    public init(id: String, name: String, baseUrl: String = "", oauthProviderId: String = "") {
        self.id = id
        self.name = name
        self.baseUrl = baseUrl
        self.oauthProviderId = oauthProviderId
    }
}

public struct HostModelCatalogItem: Sendable, Hashable, Identifiable {
    public let id: String
    public let displayName: String
    public let contextWindowTokens: Int
    public let modality: String
    public let hidden: Bool

    public init(
        id: String,
        displayName: String = "",
        contextWindowTokens: Int = 128_000,
        modality: String = "chat",
        hidden: Bool = false
    ) {
        self.id = id
        self.displayName = displayName.isEmpty ? id : displayName
        self.contextWindowTokens = max(1_000, contextWindowTokens)
        self.modality = modality
        self.hidden = hidden
    }
}

public struct HostModelPickerGroup: Sendable, Hashable, Identifiable {
    public var id: String { providerId }
    public let providerId: String
    public let providerName: String
    public let providerBaseUrl: String
    public let profiles: [ModelSummaryProfile]
    public let catalogModels: [HostModelCatalogItem]

    public init(
        providerId: String,
        providerName: String,
        providerBaseUrl: String = "",
        profiles: [ModelSummaryProfile] = [],
        catalogModels: [HostModelCatalogItem] = []
    ) {
        self.providerId = providerId
        self.providerName = providerName
        self.providerBaseUrl = providerBaseUrl
        self.profiles = profiles
        self.catalogModels = catalogModels
    }
}

public enum HostModelPickerCore {
    public static let favoritesStorageKey = "rokbot_fav_models_v1"

    public static func favoriteKey(providerId: String, model: String) -> String {
        "\(providerId)::\(model)"
    }

    public static func loadFavorites(defaults: UserDefaults = .standard) -> Set<String> {
        guard let arr = defaults.stringArray(forKey: favoritesStorageKey) else { return [] }
        return Set(arr)
    }

    @discardableResult
    public static func toggleFavorite(_ favKey: String, defaults: UserDefaults = .standard) -> Set<String> {
        var set = loadFavorites(defaults: defaults)
        if set.contains(favKey) {
            set.remove(favKey)
        } else {
            set.insert(favKey)
        }
        defaults.set(Array(set).sorted(), forKey: favoritesStorageKey)
        return set
    }

    public static func formatShortContext(_ tokens: Int?) -> String? {
        guard let n = tokens, n > 0 else { return nil }
        if n >= 1_000_000 {
            if n % 1_000_000 == 0 {
                return "\(n / 1_000_000)M"
            }
            return String(format: "%.1fM", Double(n) / 1_000_000.0)
        }
        return "\(Int((Double(n) / 1000.0).rounded()))K"
    }

    public static func displayModelName(profileName: String, model: String, providerName: String) -> String {
        let nm = profileName.isEmpty ? model : profileName
        let prefix = "\(providerName) · "
        if !providerName.isEmpty && nm.hasPrefix(prefix) {
            return String(nm.dropFirst(prefix.count))
        }
        return nm.isEmpty ? model : nm
    }

    public static func isProviderGroupExpanded(
        providerId: String,
        expandedProviderIds: Set<String>,
        scope: HostModelFilterScope,
        searchQuery: String
    ) -> Bool {
        if !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return true }
        switch scope {
        case .favorites:
            return true
        case .provider(let onlyId):
            return onlyId == providerId
        case .all:
            return expandedProviderIds.contains(providerId)
        }
    }

    private static let aggregatorBrandKeys: Set<String> = [
        "openrouter",
        "siliconflow",
        "newapi",
        "ai302",
        "aihubmix",
        "together",
        "fireworks",
        "bedrock",
        "vertexai",
        "azure",
        "cloudflare",
        "huggingface",
        "modelscope",
    ]

    public static func resolveModelBrandKey(name: String, baseUrl: String = "", extra: String = "") -> String {
        let nameExtra = "\(name) \(extra)".lowercased()
        let url = baseUrl.lowercased()
        let hay = "\(nameExtra) \(url)"
        if hay.contains("copilot") || hay.contains("githubcopilot") { return "githubcopilot" }
        if hay.contains("github") { return "github" }
        if hay.contains("geminicli") || hay.contains("gemini cli") { return "geminicli" }
        if hay.contains("gemini") || hay.contains("aistudio") || hay.contains("antigravity") { return "gemini" }
        if hay.contains("vertex") { return "vertexai" }
        if hay.contains("google") { return "google" }
        if hay.contains("claude") || hay.contains("sonnet") || hay.contains("opus") || hay.contains("haiku") { return "claude" }
        if hay.contains("anthropic") { return "anthropic" }
        if hay.contains("deepseek") || nameExtra.range(of: "(?:^|[^a-z0-9])ds(?:$|[^a-z0-9])", options: .regularExpression) != nil { return "deepseek" }
        if hay.contains("bailian") || hay.contains("dashscope") || hay.contains("百炼") { return "bailian" }
        if hay.contains("qwen") || hay.contains("qwq") || hay.contains("tongyi") || hay.contains("通义") { return "qwen" }
        if hay.contains("volcengine") || hay.contains("ark.cn-") || hay.contains("火山") { return "volcengine" }
        if hay.contains("doubao") || hay.contains("豆包") { return "doubao" }
        if hay.contains("silicon") || hay.contains("硅基") { return "siliconflow" }
        if hay.contains("zhipu") || hay.contains("bigmodel") || hay.contains("glm") || hay.contains("智谱") { return "zhipu" }
        if hay.contains("kimi") { return "kimi" }
        if hay.contains("moonshot") || hay.contains("月之暗面") { return "moonshot" }
        if hay.contains("minimax") { return "minimax" }
        if hay.contains("stepfun") || hay.contains("阶跃") { return "stepfun" }
        if hay.contains("hunyuan") || hay.contains("混元") || hay.contains("tencent") { return "hunyuan" }
        if hay.contains("wenxin") || hay.contains("ernie") || hay.contains("文心") { return "wenxin" }
        if hay.contains("qianfan") || hay.contains("baidu") || hay.contains("百度") { return "baiducloud" }
        if hay.contains("lingyi") || hay.contains("01.ai") || hay.contains("零一") || nameExtra.trimmingCharacters(in: .whitespacesAndNewlines) == "yi" { return "yi" }
        if hay.contains("modelscope") || hay.contains("魔搭") { return "modelscope" }
        if hay.contains("grok") { return "grok" }
        if hay.contains("xai") || hay.contains("api.x.ai") { return "xai" }
        if hay.contains("groq") { return "groq" }
        if hay.contains("openrouter") { return "openrouter" }
        if hay.contains("mistral") || hay.contains("codestral") { return "mistral" }
        if hay.contains("together") { return "together" }
        if hay.contains("fireworks") { return "fireworks" }
        if hay.contains("perplexity") { return "perplexity" }
        if hay.contains("nvidia") { return "nvidia" }
        if hay.contains("cerebras") { return "cerebras" }
        if hay.contains("azure") { return "azure" }
        if hay.contains("bedrock") { return "bedrock" }
        if hay.contains("huggingface") || hay.contains("hugging face") { return "huggingface" }
        if hay.contains("302.ai") || hay.contains("ai302") { return "ai302" }
        if hay.contains("aihubmix") { return "aihubmix" }
        if hay.contains("newapi") || hay.contains("oneapi") { return "newapi" }
        if hay.contains("ollama") || hay.contains("11434") { return "ollama" }
        if hay.contains("lmstudio") || hay.contains("lm studio") || hay.contains("1234") { return "lmstudio" }
        if hay.contains("vllm") { return "vllm" }
        if hay.contains("llamacpp") || hay.contains("llama.cpp") { return "llamacpp" }
        if hay.contains("cloudflare") { return "cloudflare" }
        if hay.contains("cohere") { return "cohere" }
        if hay.contains("cursor") { return "cursor" }
        if hay.contains("replicate") { return "replicate" }
        if nameExtra.contains("openai") || url.contains("api.openai.com") || hay.contains("chatgpt") || hay.contains("codex") || hay.contains("gpt-") || hay.contains("gpt") ||
            nameExtra.range(of: "(?:^|[^a-z0-9])o[134]-", options: .regularExpression) != nil {
            return "openai"
        }
        if hay.contains("demo") { return "demo" }
        return "custom-oauth"
    }

    public static func resolveProfileBrandKey(
        model: String,
        profileName: String = "",
        providerName: String = "",
        providerBaseUrl: String = "",
        oauthProviderId: String = ""
    ) -> String {
        let provKey = resolveModelBrandKey(name: providerName, baseUrl: providerBaseUrl, extra: oauthProviderId)
        if provKey == "custom-oauth" || aggregatorBrandKeys.contains(provKey) {
            let modelKey = resolveModelBrandKey(name: model, extra: profileName)
            if modelKey != "custom-oauth" { return modelKey }
        }
        return provKey
    }

    public static func buildGroups(
        profiles: [ModelSummaryProfile],
        providers: [HostModelProviderInfo] = [],
        catalogByProvider: [String: [HostModelCatalogItem]] = [:],
        scope: HostModelFilterScope = .all,
        query: String = "",
        favorites: Set<String> = [],
        includeCatalog: Bool = false
    ) -> (groups: [HostModelPickerGroup], exactMatch: Bool) {
        let q = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var order: [String] = []
        var provMeta: [String: (name: String, baseUrl: String)] = [:]
        for p in providers {
            if provMeta[p.id] == nil { order.append(p.id) }
            provMeta[p.id] = (p.name.isEmpty ? p.id : p.name, p.baseUrl)
        }
        var byProv: [String: [ModelSummaryProfile]] = [:]
        for pr in profiles {
            let pid = pr.providerId.isEmpty ? "default" : pr.providerId
            if provMeta[pid] == nil {
                order.append(pid)
                provMeta[pid] = (pr.providerName.isEmpty ? pid : pr.providerName, "")
            }
            byProv[pid, default: []].append(pr)
        }

        var groups: [HostModelPickerGroup] = []
        var exactMatch = false

        for pid in order {
            if case .provider(let onlyId) = scope, onlyId != pid { continue }
            guard let meta = provMeta[pid] else { continue }
            let provProfs = byProv[pid] ?? []
            var seenModels = Set<String>()
            var matchedProfs: [ModelSummaryProfile] = []

            for pr in provProfs {
                seenModels.insert(pr.model)
                let fk = favoriteKey(providerId: pid, model: pr.model)
                if case .favorites = scope, !favorites.contains(fk) { continue }
                let disp = displayModelName(profileName: pr.name, model: pr.model, providerName: meta.name)
                if !q.isEmpty {
                    let hay = "\(disp) \(pr.model) \(meta.name) \(pid) \(pr.accountLabel ?? "")".lowercased()
                    if !hay.contains(q) { continue }
                }
                if !q.isEmpty && pr.model.lowercased() == q { exactMatch = true }
                matchedProfs.append(pr)
            }

            var matchedCat: [HostModelCatalogItem] = []
            if includeCatalog {
                var extraShown = 0
                for item in catalogByProvider[pid] ?? [] {
                    if item.hidden || (!item.modality.isEmpty && item.modality != "chat") { continue }
                    if seenModels.contains(item.id) { continue }
                    if q.isEmpty && extraShown >= 24 { break }
                    let fk = favoriteKey(providerId: pid, model: item.id)
                    if case .favorites = scope, !favorites.contains(fk) { continue }
                    if !q.isEmpty {
                        let hay = "\(item.displayName) \(item.id) \(meta.name)".lowercased()
                        if !hay.contains(q) { continue }
                    }
                    if !q.isEmpty && item.id.lowercased() == q { exactMatch = true }
                    matchedCat.append(item)
                    extraShown += 1
                }
            }

            if !matchedProfs.isEmpty || !matchedCat.isEmpty {
                groups.append(
                    HostModelPickerGroup(
                        providerId: pid,
                        providerName: meta.name,
                        providerBaseUrl: meta.baseUrl,
                        profiles: matchedProfs,
                        catalogModels: matchedCat
                    )
                )
            }
        }

        return (groups, exactMatch)
    }

    public static func shouldOfferCustomModel(
        query: String,
        exactMatch: Bool,
        canAddCustom: Bool
    ) -> Bool {
        canAddCustom && !exactMatch && !query.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }
}
