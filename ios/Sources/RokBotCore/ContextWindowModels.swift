import Foundation

// MARK: - Bot Context Window Inspector Models (Android BotContextModel.java parity)

public struct ContextPromptCacheInfo: Sendable, Equatable {
    public var supported: Bool
    public var hitRatePercent: Double
    public var cacheReadTokens: Int64
    public var cacheWriteTokens: Int64
    public var uncachedInputTokens: Int64

    public init(
        supported: Bool = false,
        hitRatePercent: Double = 0,
        cacheReadTokens: Int64 = 0,
        cacheWriteTokens: Int64 = 0,
        uncachedInputTokens: Int64 = 0
    ) {
        self.supported = supported
        self.hitRatePercent = hitRatePercent
        self.cacheReadTokens = cacheReadTokens
        self.cacheWriteTokens = cacheWriteTokens
        self.uncachedInputTokens = uncachedInputTokens
    }
}

public struct ContextCompactionInfo: Sendable, Equatable {
    public var enabled: Bool
    public var thresholdTokens: Int64
    public var rawThresholdTokens: Int64
    public var thresholdPercentOfWindow: Double
    public var thresholdSource: String
    public var capTokens: Int64
    public var capSource: String
    public var capped: Bool
    public var outputReserve: Int64
    public var inputBudget: Int64
    public var idleMs: Int64
    public var minGrowthTokens: Int64
    public var compacting: Bool
    public var lastCompactedAt: Int64
    public var lastCompactedBeforeTokens: Int64
    public var lastCompactedSource: String

    public init(
        enabled: Bool = true,
        thresholdTokens: Int64 = 0,
        rawThresholdTokens: Int64 = 0,
        thresholdPercentOfWindow: Double = 0,
        thresholdSource: String = "none",
        capTokens: Int64 = 0,
        capSource: String = "none",
        capped: Bool = false,
        outputReserve: Int64 = 0,
        inputBudget: Int64 = 0,
        idleMs: Int64 = 0,
        minGrowthTokens: Int64 = 0,
        compacting: Bool = false,
        lastCompactedAt: Int64 = 0,
        lastCompactedBeforeTokens: Int64 = 0,
        lastCompactedSource: String = ""
    ) {
        self.enabled = enabled
        self.thresholdTokens = thresholdTokens
        self.rawThresholdTokens = rawThresholdTokens
        self.thresholdPercentOfWindow = thresholdPercentOfWindow
        self.thresholdSource = thresholdSource
        self.capTokens = capTokens
        self.capSource = capSource
        self.capped = capped
        self.outputReserve = outputReserve
        self.inputBudget = inputBudget
        self.idleMs = idleMs
        self.minGrowthTokens = minGrowthTokens
        self.compacting = compacting
        self.lastCompactedAt = lastCompactedAt
        self.lastCompactedBeforeTokens = lastCompactedBeforeTokens
        self.lastCompactedSource = lastCompactedSource
    }
}

public struct ContextBreakdownInfo: Sendable, Equatable {
    public var systemTokens: Int64
    public var toolsTokens: Int64
    public var toolResultsTokens: Int64
    public var conversationTokens: Int64
    public var remainingTokens: Int64
    public var systemCount: Int
    public var toolsCount: Int
    public var toolResultsCount: Int
    public var conversationCount: Int

    public init(
        systemTokens: Int64 = 0,
        toolsTokens: Int64 = 0,
        toolResultsTokens: Int64 = 0,
        conversationTokens: Int64 = 0,
        remainingTokens: Int64 = 0,
        systemCount: Int = 0,
        toolsCount: Int = 0,
        toolResultsCount: Int = 0,
        conversationCount: Int = 0
    ) {
        self.systemTokens = systemTokens
        self.toolsTokens = toolsTokens
        self.toolResultsTokens = toolResultsTokens
        self.conversationTokens = conversationTokens
        self.remainingTokens = remainingTokens
        self.systemCount = systemCount
        self.toolsCount = toolsCount
        self.toolResultsCount = toolResultsCount
        self.conversationCount = conversationCount
    }
}

public struct ContextWindowItem: Sendable, Equatable, Identifiable {
    public var id: String
    public var category: String
    public var title: String
    public var subtitle: String
    public var tokens: Int64
    public var charCount: Int
    public var truncated: Bool
    public var preview: String
    public var content: String

    public init(
        id: String,
        category: String,
        title: String,
        subtitle: String = "",
        tokens: Int64 = 0,
        charCount: Int = 0,
        truncated: Bool = false,
        preview: String = "",
        content: String = ""
    ) {
        self.id = id
        self.category = category
        self.title = title
        self.subtitle = subtitle
        self.tokens = tokens
        self.charCount = charCount
        self.truncated = truncated
        self.preview = preview
        self.content = content
    }
}

public struct ContextWindowSnapshot: Sendable, Equatable {
    public var ok: Bool
    public var agentId: String
    public var agentName: String
    public var isRunning: Bool
    public var inFlight: Bool
    public var source: String
    public var observedAt: Int64
    public var model: String
    public var reportedModel: String
    public var providerName: String
    public var apiFormat: String
    public var usedTokens: Int64
    public var contextWindowTokens: Int64
    public var usagePercent: Double
    public var remainingTokens: Int64
    public var estimatedRemainingRequests: Int64
    public var health: String
    public var promptCache: ContextPromptCacheInfo
    public var compaction: ContextCompactionInfo
    public var breakdown: ContextBreakdownInfo
    public var items: [ContextWindowItem]

    public init(
        ok: Bool = true,
        agentId: String = "",
        agentName: String = "",
        isRunning: Bool = false,
        inFlight: Bool = false,
        source: String = "empty",
        observedAt: Int64 = 0,
        model: String = "",
        reportedModel: String = "",
        providerName: String = "",
        apiFormat: String = "",
        usedTokens: Int64 = 0,
        contextWindowTokens: Int64 = 0,
        usagePercent: Double = 0,
        remainingTokens: Int64 = 0,
        estimatedRemainingRequests: Int64 = -1,
        health: String = "unknown",
        promptCache: ContextPromptCacheInfo = ContextPromptCacheInfo(),
        compaction: ContextCompactionInfo = ContextCompactionInfo(),
        breakdown: ContextBreakdownInfo = ContextBreakdownInfo(),
        items: [ContextWindowItem] = []
    ) {
        self.ok = ok
        self.agentId = agentId
        self.agentName = agentName
        self.isRunning = isRunning
        self.inFlight = inFlight
        self.source = source
        self.observedAt = observedAt
        self.model = model
        self.reportedModel = reportedModel
        self.providerName = providerName
        self.apiFormat = apiFormat
        self.usedTokens = usedTokens
        self.contextWindowTokens = contextWindowTokens
        self.usagePercent = usagePercent
        self.remainingTokens = remainingTokens
        self.estimatedRemainingRequests = estimatedRemainingRequests
        self.health = health
        self.promptCache = promptCache
        self.compaction = compaction
        self.breakdown = breakdown
        self.items = items
    }

    public var safeUsageRatio: Double {
        guard contextWindowTokens > 0, usedTokens > 0 else { return 0 }
        return min(1.0, max(0.0, Double(usedTokens) / Double(contextWindowTokens)))
    }
}

public enum ContextWindowParser {
    public static func parse(_ root: JSONValue) -> ContextWindowSnapshot {
        let pcObj = root["promptCache"]?.object
        let promptCache = ContextPromptCacheInfo(
            supported: pcObj?["supported"]?.bool ?? false,
            hitRatePercent: max(0, min(100, pcObj?["hitRatePercent"]?.double ?? 0)),
            cacheReadTokens: i64(pcObj?["cacheReadTokens"]),
            cacheWriteTokens: i64(pcObj?["cacheWriteTokens"]),
            uncachedInputTokens: i64(pcObj?["uncachedInputTokens"])
        )

        let cObj = root["compaction"]?.object
        let lastObj = cObj?["lastCompacted"]?.object
        let compaction = ContextCompactionInfo(
            enabled: cObj?["enabled"]?.bool ?? true,
            thresholdTokens: i64(cObj?["thresholdTokens"]),
            rawThresholdTokens: i64(cObj?["rawThresholdTokens"]),
            thresholdPercentOfWindow: cObj?["thresholdPercentOfWindow"]?.double ?? 0,
            thresholdSource: nonEmpty(cObj?["thresholdSource"]?.text) ?? "none",
            capTokens: i64(cObj?["capTokens"]),
            capSource: nonEmpty(cObj?["capSource"]?.text) ?? "none",
            capped: cObj?["capped"]?.bool ?? false,
            outputReserve: i64(cObj?["outputReserve"]),
            inputBudget: i64(cObj?["inputBudget"]),
            idleMs: i64(cObj?["idleMs"]),
            minGrowthTokens: i64(cObj?["minGrowthTokens"]),
            compacting: cObj?["compacting"]?.bool ?? false,
            lastCompactedAt: i64(lastObj?["at"]),
            lastCompactedBeforeTokens: i64(lastObj?["inputTokensAtCompaction"]),
            lastCompactedSource: lastObj?["source"]?.text ?? ""
        )

        let bObj = root["breakdown"]?.object
        let usedTokens = max(0, i64(root["usedTokens"]))
        let windowTokens = max(0, i64(root["contextWindowTokens"]))
        let computedPercent: Double = {
            if let p = root["usagePercent"]?.double, p.isFinite, windowTokens > 0 {
                return max(0, p)
            }
            guard windowTokens > 0 else { return 0 }
            return (Double(usedTokens) / Double(windowTokens)) * 100.0
        }()
        let remainingTokens = max(0, bObj?["remainingTokens"] != nil
            ? i64(bObj?["remainingTokens"])
            : (root["remainingTokens"] != nil ? i64(root["remainingTokens"]) : max(0, windowTokens - usedTokens)))

        var sysTok = i64(bObj?["systemTokens"])
        var toolsTok = i64(bObj?["toolsTokens"])
        var toolResTok = i64(bObj?["toolResultsTokens"])
        var convTok = i64(bObj?["conversationTokens"])
        var sysCnt = bObj?["systemCount"]?.int ?? 0
        var toolsCnt = bObj?["toolsCount"]?.int ?? 0
        var toolResCnt = bObj?["toolResultsCount"]?.int ?? 0
        var convCnt = bObj?["conversationCount"]?.int ?? 0

        let items: [ContextWindowItem] = (root["items"]?.array ?? []).enumerated().compactMap { idx, el in
            guard let o = el.object else { return nil }
            let cat = nonEmpty(o["category"]?.text) ?? "conversation"
            let tok = max(0, i64(o["tokens"]))
            let preview = o["preview"]?.text ?? ""
            let content = o["content"]?.text ?? preview
            return ContextWindowItem(
                id: nonEmpty(o["id"]?.text) ?? "ctx-\(idx)",
                category: cat,
                title: nonEmpty(o["title"]?.text) ?? nonEmpty(o["label"]?.text) ?? "",
                subtitle: o["subtitle"]?.text ?? "",
                tokens: tok,
                charCount: o["charCount"]?.int ?? content.count,
                truncated: o["truncated"]?.bool ?? false,
                preview: preview,
                content: content
            )
        }

        // If host didn't send breakdown totals, derive from items safely.
        if bObj == nil && !items.isEmpty {
            sysTok = 0; toolsTok = 0; toolResTok = 0; convTok = 0
            sysCnt = 0; toolsCnt = 0; toolResCnt = 0; convCnt = 0
            for it in items {
                switch it.category {
                case "system": sysTok += it.tokens; sysCnt += 1
                case "tools": toolsTok += it.tokens; toolsCnt += 1
                case "tool_results": toolResTok += it.tokens; toolResCnt += 1
                default: convTok += it.tokens; convCnt += 1
                }
            }
        }

        let breakdown = ContextBreakdownInfo(
            systemTokens: sysTok,
            toolsTokens: toolsTok,
            toolResultsTokens: toolResTok,
            conversationTokens: convTok,
            remainingTokens: remainingTokens,
            systemCount: sysCnt,
            toolsCount: toolsCnt,
            toolResultsCount: toolResCnt,
            conversationCount: convCnt
        )

        let estReqs: Int64 = {
            if let v = root["estimatedRemainingRequests"]?.double, v.isFinite {
                return Int64(v)
            }
            return -1
        }()

        let health: String = {
            if let h = nonEmpty(root["health"]?.text) { return h }
            guard windowTokens > 0 else { return "unknown" }
            if compaction.thresholdTokens > 0 && usedTokens >= compaction.thresholdTokens {
                return "over_threshold"
            }
            if computedPercent >= 80 { return "near_threshold" }
            if computedPercent >= 60 { return "elevated" }
            return "healthy"
        }()

        return ContextWindowSnapshot(
            ok: root["ok"]?.bool ?? true,
            agentId: root["agentId"]?.text ?? "",
            agentName: root["agentName"]?.text ?? "",
            isRunning: root["isRunning"]?.bool ?? false,
            inFlight: root["inFlight"]?.bool ?? false,
            source: nonEmpty(root["source"]?.text) ?? (items.isEmpty ? "empty" : "transcript"),
            observedAt: i64(root["observedAt"]),
            model: root["model"]?.text ?? "",
            reportedModel: root["reportedModel"]?.text ?? "",
            providerName: root["providerName"]?.text ?? "",
            apiFormat: root["apiFormat"]?.text ?? "",
            usedTokens: usedTokens,
            contextWindowTokens: windowTokens,
            usagePercent: computedPercent,
            remainingTokens: remainingTokens,
            estimatedRemainingRequests: estReqs,
            health: health,
            promptCache: promptCache,
            compaction: compaction,
            breakdown: breakdown,
            items: items
        )
    }

    private static func i64(_ val: JSONValue?) -> Int64 {
        guard let d = val?.double, d.isFinite, d > 0 else { return 0 }
        return Int64(d.rounded())
    }

    private static func nonEmpty(_ s: String?) -> String? {
        guard let t = s?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
        return t
    }
}

public enum ContextWindowFormatting {
    public static func formatTokens(_ tokens: Int64) -> String {
        let v = max(0, tokens)
        if v >= 1_000_000 {
            let m = Double(v) / 1_000_000.0
            let s = String(format: m.truncatingRemainder(dividingBy: 1) < 0.05 ? "%.0f" : "%.1f", m)
            return "\(s.replacingOccurrences(of: #"\.0$"#, with: "", options: .regularExpression))M"
        }
        if v >= 100_000 {
            return "\(Int((Double(v) / 1000.0).rounded()))K"
        }
        if v >= 1_000 {
            let k = Double(v) / 1000.0
            return "\(String(format: "%.1f", k).replacingOccurrences(of: #"\.0$"#, with: "", options: .regularExpression))K"
        }
        return "\(v)"
    }

    public static func formatPercent(_ pct: Double) -> String {
        let safe = max(0, pct)
        if safe == 0 { return "0%" }
        if safe < 1 { return String(format: "%.1f%%", safe) }
        return String(format: "%.0f%%", safe)
    }

    public static func healthLabel(_ health: String, isZh: Bool) -> String {
        switch health {
        case "over_threshold": return isZh ? "超过阈值" : "Over threshold"
        case "near_threshold": return isZh ? "接近阈值" : "Near threshold"
        case "elevated": return isZh ? "偏高" : "Elevated"
        case "healthy": return isZh ? "健康" : "Healthy"
        default: return isZh ? "未知" : "Unknown"
        }
    }

    public static func sourceLabel(_ source: String, inFlight: Bool, compacting: Bool, isZh: Bool) -> String {
        if compacting { return isZh ? "压缩中" : "Compacting" }
        if inFlight { return isZh ? "请求中" : "In flight" }
        switch source {
        case "live": return isZh ? "实时" : "Live"
        case "compacted": return isZh ? "已压缩" : "Compacted"
        case "recent": return isZh ? "最近请求" : "Recent"
        case "empty": return isZh ? "暂无" : "Empty"
        default: return isZh ? "会话估算" : "Estimated"
        }
    }

    public static func categoryLabel(_ category: String, isZh: Bool) -> String {
        switch category {
        case "system": return isZh ? "系统提示词" : "System Prompt"
        case "tools": return isZh ? "工具" : "Tools"
        case "tool_results": return isZh ? "工具结果" : "Tool Results"
        case "conversation": return isZh ? "会话内容" : "Conversation"
        default: return isZh ? "其他" : "Other"
        }
    }

    public static func formatThresholdDetail(_ comp: ContextCompactionInfo, isZh: Bool) -> String {
        if !comp.enabled {
            return isZh ? "自动压缩已关闭" : "Auto-compaction disabled"
        }
        guard comp.thresholdTokens > 0 else {
            return isZh ? "按模型默认策略自动触发" : "Model default threshold"
        }
        var parts = ["\(formatTokens(comp.thresholdTokens)) tokens"]
        var sub: [String] = []
        if comp.thresholdPercentOfWindow > 0 {
            sub.append(formatPercent(comp.thresholdPercentOfWindow))
        }
        if comp.thresholdSource == "default" {
            sub.append(isZh ? "默认 90%" : "default 90%")
        } else if !comp.thresholdSource.isEmpty && comp.thresholdSource != "none" {
            sub.append(comp.thresholdSource)
        }
        if comp.capped {
            sub.append(isZh ? "已受上限约束" : "capped")
        }
        if !sub.isEmpty {
            parts.append("(\(sub.joined(separator: " · ")))")
        }
        return parts.joined(separator: " ")
    }

    public static func formatIdleDelay(_ idleMs: Int64, isZh: Bool) -> String {
        guard idleMs > 0 else {
            return isZh ? "达到阈值后自动触发" : "Triggers automatically at threshold"
        }
        let sec = max(1, Int((Double(idleMs) / 1000.0).rounded()))
        if sec >= 60 {
            let min = sec / 60
            return isZh ? "空闲 \(min) 分钟后自动触发" : "Auto-triggers after \(min)m idle"
        }
        return isZh ? "空闲 \(sec) 秒后自动触发" : "Auto-triggers after \(sec)s idle"
    }
}
