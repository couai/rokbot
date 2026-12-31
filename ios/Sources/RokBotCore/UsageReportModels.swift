import Foundation

// MARK: - Usage Report V2 Models (Android UsageReport.java & UsageModel.java parity)

public struct UsageTotalsV2: Sendable, Equatable {
    public var requests: Int64 = 0
    public var input: Int64 = 0
    public var output: Int64 = 0
    public var total: Int64 = 0
    public var cached: Int64 = 0
    public var cacheWrite: Int64 = 0
    public var reasoning: Int64 = 0
    public var failed: Int64 = 0
    public var cancelled: Int64 = 0
    public var statusRecorded: Int64 = 0
    public var durationRecorded: Int64 = 0
    public var ttftRecorded: Int64 = 0
    public var costRecorded: Int64 = 0
    public var avgDurationMs: Double?
    public var p50DurationMs: Double?
    public var p95DurationMs: Double?
    public var avgTtftMs: Double?
    public var p50TtftMs: Double?
    public var outputTokensPerSec: Double?
    public var totalTokensPerSec: Double?
    public var failureRate: Double?
    public var cacheHitRate: Double?
    public var cost: Double?

    public init() {}

    public mutating func read(from obj: [String: JSONValue]?) {
        guard let obj else { return }
        requests = UsageReportV2Parser.countOf(obj, "requests")
        input = UsageReportV2Parser.countOf(obj, "input")
        output = UsageReportV2Parser.countOf(obj, "output")
        if obj["total"] != nil {
            total = UsageReportV2Parser.countOf(obj, "total")
        } else {
            total = input + output
        }
        cached = UsageReportV2Parser.countOf(obj, "cached")
        cacheWrite = UsageReportV2Parser.countOf(obj, "cacheWrite")
        reasoning = UsageReportV2Parser.countOf(obj, "reasoning")
        failed = UsageReportV2Parser.countOf(obj, "failed")
        cancelled = UsageReportV2Parser.countOf(obj, "cancelled")
        statusRecorded = UsageReportV2Parser.countOf(obj, "statusRecorded")
        durationRecorded = UsageReportV2Parser.countOf(obj, "durationRecorded")
        ttftRecorded = UsageReportV2Parser.countOf(obj, "ttftRecorded")
        costRecorded = UsageReportV2Parser.countOf(obj, "costRecorded")
        avgDurationMs = UsageReportV2Parser.numOf(obj, "avgDurationMs")
        p50DurationMs = UsageReportV2Parser.numOf(obj, "p50DurationMs")
        p95DurationMs = UsageReportV2Parser.numOf(obj, "p95DurationMs")
        avgTtftMs = UsageReportV2Parser.numOf(obj, "avgTtftMs")
        p50TtftMs = UsageReportV2Parser.numOf(obj, "p50TtftMs")
        outputTokensPerSec = UsageReportV2Parser.numOf(obj, "outputTokensPerSec")
        totalTokensPerSec = UsageReportV2Parser.numOf(obj, "totalTokensPerSec")
        failureRate = UsageReportV2Parser.numOf(obj, "failureRate")
        cacheHitRate = UsageReportV2Parser.numOf(obj, "cacheHitRate")
        cost = UsageReportV2Parser.numOf(obj, "cost")
    }
}

public struct UsageDimensionRowV2: Sendable, Equatable, Identifiable {
    public var id: String { key }
    public var key: String
    public var label: String?
    public var share: Double
    public var totals: UsageTotalsV2

    public init(key: String, label: String?, share: Double, totals: UsageTotalsV2) {
        self.key = key
        self.label = label
        self.share = share
        self.totals = totals
    }
}

public struct UsageModelTotalV2: Sendable, Equatable {
    public var model: String
    public var total: Int64

    public init(model: String, total: Int64) {
        self.model = model
        self.total = total
    }
}

public struct UsageBucketV2: Sendable, Equatable, Identifiable {
    public var id: String { start }
    public var start: String
    public var totals: UsageTotalsV2
    public var models: [UsageModelTotalV2]

    public init(start: String, totals: UsageTotalsV2, models: [UsageModelTotalV2] = []) {
        self.start = start
        self.totals = totals
        self.models = models
    }
}

public struct UsageFilterOptionV2: Sendable, Equatable, Identifiable {
    public var id: String { key }
    public var key: String
    public var label: String?
    public var requests: Int64

    public init(key: String, label: String?, requests: Int64) {
        self.key = key
        self.label = label
        self.requests = requests
    }
}

public struct UsageRoleBreakdownItemV2: Sendable, Equatable, Identifiable {
    public var id: String { role }
    public var role: String
    public var labelZh: String
    public var labelEn: String
    public var share: Double
    public var totals: UsageTotalsV2

    public init(
        role: String,
        labelZh: String,
        labelEn: String,
        share: Double,
        totals: UsageTotalsV2
    ) {
        self.role = role
        self.labelZh = labelZh
        self.labelEn = labelEn
        self.share = share
        self.totals = totals
    }
}

public struct UsageRequestItemV2: Sendable, Equatable, Identifiable {
    public var id: String
    public var at: String?
    public var kind: String?
    public var role: String?
    public var subagentId: String?
    public var model: String?
    public var agentId: String?
    public var agent: String?
    public var userId: String?
    public var user: String?
    public var profileId: String?
    public var profile: String?
    public var providerId: String?
    public var provider: String?
    public var effort: String?
    public var status: String?
    public var error: String?
    public var requestId: String?
    public var input: Int64
    public var output: Int64
    public var total: Int64
    public var cached: Int64
    public var cacheWrite: Int64
    public var reasoning: Int64
    public var durationMs: Int64?
    public var ttftMs: Int64?
    public var generationMs: Int64?
    public var hasOutputTokensPerSec: Bool = false
    public var outputTokensPerSec: Double?
    public var totalTokensPerSec: Double?
    public var cacheHitRate: Double?
    public var cost: Double?

    public var effectiveCacheHitRate: Double? {
        if let cacheHitRate, cacheHitRate.isFinite, cacheHitRate >= 0 {
            return min(1.0, cacheHitRate)
        }
        guard input > 0, cached >= 0 else { return nil }
        return min(1.0, max(0.0, Double(cached) / Double(input)))
    }

    public var effectiveOutputTokensPerSec: Double? {
        if hasOutputTokensPerSec {
            if let outputTokensPerSec, outputTokensPerSec.isFinite, outputTokensPerSec > 0 {
                return outputTokensPerSec
            }
            return nil
        }
        let visibleOutput = max(0, output - max(0, reasoning))
        guard visibleOutput > 0 else { return nil }
        let durMs: Int64? = (durationMs != nil && durationMs! > 0) ? durationMs : nil
        let minValidGenMs = durMs != nil ? max(50.0, 0.05 * Double(durMs!)) : 50.0
        let effMs: Int64?
        if let gen = generationMs, gen > 0 {
            effMs = Double(gen) < minValidGenMs ? durMs : gen
        } else {
            effMs = durMs
        }
        guard let effMs, effMs > 0 else { return nil }
        return (Double(visibleOutput) / (Double(effMs) / 1000.0) * 10.0).rounded() / 10.0
    }
}

public struct UsageReportV2: Sendable, Equatable {
    public static let noneKey = "(none)"
    public static let dimensionsOrder = ["model", "provider", "profile", "kind", "agent", "user"]
    public static let filterKeys = ["model", "provider", "profile", "kind", "role", "agent", "user", "status"]
    public static let pageSize = 20

    public var version: Int = 0
    public var timeZone: String = ""
    public var today: String = ""
    public var generatedAt: String = ""
    public var rangeId: String = "today"
    public var from: String = ""
    public var to: String = ""
    public var unit: String = "day" // "hour" | "day" | "month"
    public var days: Int = 0
    public var previousFrom: String?
    public var previousTo: String?
    public var scope: String = "self"
    public var canViewAllUsers: Bool = false
    public var multiUser: Bool = false
    public var currentUserId: String?
    public var currency: String?
    public var filters: [String: String] = [:]
    public var priced: Bool = false
    public var totals: UsageTotalsV2 = UsageTotalsV2()
    public var previousTotals: UsageTotalsV2?
    public var changes: [String: Double?]?
    public var series: [String] = []
    public var buckets: [UsageBucketV2] = []
    public var dimensions: [String: [UsageDimensionRowV2]] = [:]
    public var roleBreakdown: [UsageRoleBreakdownItemV2] = []
    public var options: [String: [UsageFilterOptionV2]] = [:]
    public var recordedRows: Int64 = 0
    public var recordedAgent: Int64 = 0
    public var recordedDuration: Int64 = 0
    public var recordedStatus: Int64 = 0
    public var recordedProfile: Int64 = 0
    public var requestTotal: Int64 = 0
    public var offset: Int = 0
    public var limit: Int = UsageReportV2.pageSize
    public var items: [UsageRequestItemV2] = []
    public var usedLegacyFallback: Bool = false

    public init() {}

    public func rows(for dimension: String) -> [UsageDimensionRowV2] {
        dimensions[dimension] ?? []
    }

    public var showUserDimension: Bool {
        scope == "all" && (multiUser || rows(for: "user").count > 1)
    }

    public var isEmpty: Bool {
        totals.requests == 0 && totals.total == 0
    }

    public func toFallbackCSV() -> String {
        var out = "bucket,total_tokens,input_tokens,output_tokens,requests,cost\n"
        for b in buckets {
            let esc = b.start.replacingOccurrences(of: "\"", with: "\"\"")
            let costStr = b.totals.cost.map { String(format: "%.6f", $0) } ?? ""
            out += "\"\(esc)\",\(b.totals.total),\(b.totals.input),\(b.totals.output),\(b.totals.requests),\(costStr)\n"
        }
        return out
    }
}

public enum UsageReportV2Parser {
    public static func parse(
        _ json: JSONValue,
        requestedRange: String = "today",
        requestedScope: String = "self",
        usedLegacyFallback: Bool = false
    ) -> UsageReportV2 {
        // Legacy GET /local/usage response with `periods: [...]`
        if usedLegacyFallback, let periods = json["periods"]?.array, !periods.isEmpty {
            return parseLegacyPeriods(json, periods: periods, requestedRange: requestedRange, requestedScope: requestedScope)
        }

        var r = UsageReportV2()
        r.usedLegacyFallback = usedLegacyFallback
        r.version = json["version"]?.int ?? 0
        r.timeZone = json["timeZone"]?.text ?? ""
        r.today = json["today"]?.text ?? ""
        r.generatedAt = json["generatedAt"]?.text ?? ""

        if let rangeObj = json["range"]?.object {
            r.rangeId = nonEmpty(rangeObj["id"]?.text) ?? requestedRange
            r.from = rangeObj["from"]?.text ?? ""
            r.to = rangeObj["to"]?.text ?? ""
            r.days = rangeObj["days"]?.int ?? 0
            let u = rangeObj["unit"]?.text ?? "day"
            r.unit = (u == "hour" || u == "month") ? u : "day"
        } else {
            r.rangeId = requestedRange
        }

        if let prevObj = json["previous"]?.object {
            r.previousFrom = nonEmpty(prevObj["from"]?.text)
            r.previousTo = nonEmpty(prevObj["to"]?.text)
        }

        if let filtersObj = json["filters"]?.object {
            for k in UsageReportV2.filterKeys {
                if let v = nonEmpty(filtersObj[k]?.text) {
                    r.filters[k] = v
                }
            }
        }

        r.priced = json["priced"]?.bool ?? false
        r.scope = (json["scope"]?.text == "all") ? "all" : (requestedScope == "all" && (json["canViewAllUsers"]?.bool ?? false) ? "all" : "self")
        r.canViewAllUsers = json["canViewAllUsers"]?.bool ?? false
        r.multiUser = json["multiUser"]?.bool ?? false
        r.currentUserId = nonEmpty(json["currentUserId"]?.text)
        if let cur = json["currency"]?.text, cur.range(of: "^[A-Z]{3}$", options: .regularExpression) != nil {
            r.currency = cur
        }

        var totals = UsageTotalsV2()
        totals.read(from: json["totals"]?.object ?? json["summary"]?.object ?? json.object)
        r.totals = totals

        if let prevTotObj = json["previousTotals"]?.object ?? json["previousSummary"]?.object {
            var pt = UsageTotalsV2()
            pt.read(from: prevTotObj)
            r.previousTotals = pt
        }

        if let changesObj = json["changes"]?.object {
            var map: [String: Double?] = [:]
            for (k, v) in changesObj {
                if let d = v.double, d.isFinite {
                    map[k] = d
                } else {
                    map[k] = nil
                }
            }
            r.changes = map
        }

        if let seriesArr = json["series"]?.array {
            for item in seriesArr {
                if let s = nonEmpty(item.text), r.series.count < 7 {
                    r.series.append(s)
                }
            }
        }

        if let bucketsArr = json["buckets"]?.array {
            r.buckets = bucketsArr.compactMap { el -> UsageBucketV2? in
                guard let obj = el.object else { return nil }
                var bt = UsageTotalsV2()
                bt.read(from: obj)
                let start = nonEmpty(obj["start"]?.text) ?? nonEmpty(obj["label"]?.text) ?? nonEmpty(obj["date"]?.text) ?? ""
                var models: [UsageModelTotalV2] = []
                if let mArr = obj["models"]?.array {
                    for m in mArr {
                        guard let mo = m.object else { continue }
                        let name = nonEmpty(mo["model"]?.text) ?? UsageReportV2.noneKey
                        models.append(UsageModelTotalV2(model: name, total: countOf(mo, "total")))
                    }
                }
                return UsageBucketV2(start: start, totals: bt, models: models)
            }
        }

        let dimsObj = json["dimensions"]?.object ?? [:]
        for dim in UsageReportV2.dimensionsOrder {
            if let arr = dimsObj[dim]?.array {
                r.dimensions[dim] = arr.compactMap { el -> UsageDimensionRowV2? in
                    guard let obj = el.object else { return nil }
                    var dt = UsageTotalsV2()
                    dt.read(from: obj)
                    let key = nonEmpty(obj["key"]?.text) ?? UsageReportV2.noneKey
                    let label = (key == UsageReportV2.noneKey) ? nil : nonEmpty(obj["label"]?.text)
                    let share = obj["share"]?.double ?? 0
                    return UsageDimensionRowV2(key: key, label: label, share: share, totals: dt)
                }
            } else {
                r.dimensions[dim] = []
            }
        }

        if let rbArr = json["roleBreakdown"]?.array {
            r.roleBreakdown = rbArr.compactMap { el -> UsageRoleBreakdownItemV2? in
                guard let obj = el.object, let role = nonEmpty(obj["role"]?.text) else { return nil }
                var rt = UsageTotalsV2()
                rt.read(from: obj)
                return UsageRoleBreakdownItemV2(
                    role: role,
                    labelZh: nonEmpty(obj["labelZh"]?.text) ?? role,
                    labelEn: nonEmpty(obj["labelEn"]?.text) ?? role,
                    share: obj["share"]?.double ?? 0,
                    totals: rt
                )
            }
        }

        let optsObj = json["options"]?.object ?? [:]
        for key in UsageReportV2.filterKeys {
            if let arr = optsObj[key]?.array {
                r.options[key] = arr.compactMap { el -> UsageFilterOptionV2? in
                    guard let obj = el.object else { return nil }
                    let k = nonEmpty(obj["key"]?.text) ?? UsageReportV2.noneKey
                    let lbl = (k == UsageReportV2.noneKey) ? nil : nonEmpty(obj["label"]?.text)
                    return UsageFilterOptionV2(key: k, label: lbl, requests: countOf(obj, "requests"))
                }
            } else {
                r.options[key] = []
            }
        }

        if let rec = json["recorded"]?.object {
            r.recordedRows = countOf(rec, "rows")
            r.recordedAgent = countOf(rec, "agent")
            r.recordedDuration = countOf(rec, "duration")
            r.recordedStatus = countOf(rec, "status")
            r.recordedProfile = countOf(rec, "profile")
        }

        if let reqs = json["requests"]?.object {
            r.requestTotal = countOf(reqs, "total")
            r.offset = max(0, reqs["offset"]?.int ?? 0)
            r.limit = max(1, reqs["limit"]?.int ?? UsageReportV2.pageSize)
            if let itemsArr = reqs["items"]?.array {
                r.items = itemsArr.enumerated().compactMap { idx, el -> UsageRequestItemV2? in
                    guard let o = el.object else { return nil }
                    let input = countOf(o, "input")
                    let output = countOf(o, "output")
                    let total = (o["total"] != nil) ? countOf(o, "total") : (input + output)
                    return UsageRequestItemV2(
                        id: nonEmpty(o["id"]?.text) ?? "req-\(idx)",
                        at: nonEmpty(o["at"]?.text),
                        kind: nonEmpty(o["kind"]?.text),
                        role: nonEmpty(o["role"]?.text),
                        subagentId: nonEmpty(o["subagentId"]?.text),
                        model: nonEmpty(o["model"]?.text),
                        agentId: nonEmpty(o["agentId"]?.text),
                        agent: nonEmpty(o["agent"]?.text),
                        userId: nonEmpty(o["userId"]?.text),
                        user: nonEmpty(o["user"]?.text),
                        profileId: nonEmpty(o["profileId"]?.text),
                        profile: nonEmpty(o["profile"]?.text),
                        providerId: nonEmpty(o["providerId"]?.text),
                        provider: nonEmpty(o["provider"]?.text),
                        effort: nonEmpty(o["effort"]?.text),
                        status: nonEmpty(o["status"]?.text),
                        error: nonEmpty(o["error"]?.text),
                        requestId: nonEmpty(o["requestId"]?.text),
                        input: input,
                        output: output,
                        total: total,
                        cached: countOf(o, "cached"),
                        cacheWrite: countOf(o, "cacheWrite"),
                        reasoning: countOf(o, "reasoning"),
                        durationMs: numOf(o, "durationMs").map { Int64($0.rounded()) },
                        ttftMs: numOf(o, "ttftMs").map { Int64($0.rounded()) },
                        generationMs: numOf(o, "generationMs").map { Int64($0.rounded()) },
                        hasOutputTokensPerSec: o["outputTokensPerSec"] != nil,
                        outputTokensPerSec: numOf(o, "outputTokensPerSec"),
                        totalTokensPerSec: numOf(o, "totalTokensPerSec"),
                        cacheHitRate: numOf(o, "cacheHitRate"),
                        cost: numOf(o, "cost")
                    )
                }
            }
        }

        return r
    }

    private static func parseLegacyPeriods(
        _ json: JSONValue,
        periods: [JSONValue],
        requestedRange: String,
        requestedScope: String
    ) -> UsageReportV2 {
        var r = UsageReportV2()
        r.usedLegacyFallback = true
        r.rangeId = requestedRange
        r.timeZone = json["timeZone"]?.text ?? ""
        r.today = json["date"]?.text ?? ""
        r.scope = requestedScope

        let target = periods.first(where: { $0["id"]?.text == requestedRange })
            ?? periods.first(where: { $0["id"]?.text == "today" })
            ?? periods.first

        guard let obj = target?.object else { return r }
        r.from = obj["from"]?.text ?? r.today
        r.to = obj["to"]?.text ?? r.today

        var t = UsageTotalsV2()
        t.requests = countOf(obj, "requests")
        t.input = countOf(obj, "inputTokens") > 0 ? countOf(obj, "inputTokens") : countOf(obj, "input")
        t.output = countOf(obj, "outputTokens") > 0 ? countOf(obj, "outputTokens") : countOf(obj, "output")
        t.total = countOf(obj, "totalTokens") > 0 ? countOf(obj, "totalTokens") : (countOf(obj, "total") > 0 ? countOf(obj, "total") : t.input + t.output)
        t.cached = countOf(obj, "cachedTokens") > 0 ? countOf(obj, "cachedTokens") : countOf(obj, "cached")
        t.cost = numOf(obj, "costUsd") ?? numOf(obj, "cost")
        if t.cost != nil { r.priced = true }
        r.totals = t

        if let byModel = obj["byModel"]?.array ?? obj["models"]?.array {
            let grand = max(Int64(1), t.total)
            r.dimensions["model"] = byModel.compactMap { el -> UsageDimensionRowV2? in
                guard let mo = el.object else { return nil }
                let key = nonEmpty(mo["model"]?.text) ?? nonEmpty(mo["key"]?.text) ?? UsageReportV2.noneKey
                var mt = UsageTotalsV2()
                mt.input = countOf(mo, "inputTokens") > 0 ? countOf(mo, "inputTokens") : countOf(mo, "input")
                mt.output = countOf(mo, "outputTokens") > 0 ? countOf(mo, "outputTokens") : countOf(mo, "output")
                mt.total = countOf(mo, "totalTokens") > 0 ? countOf(mo, "totalTokens") : (countOf(mo, "total") > 0 ? countOf(mo, "total") : mt.input + mt.output)
                mt.requests = countOf(mo, "requests")
                mt.cost = numOf(mo, "costUsd") ?? numOf(mo, "cost")
                return UsageDimensionRowV2(key: key, label: key == UsageReportV2.noneKey ? nil : key, share: Double(mt.total) / Double(grand), totals: mt)
            }.sorted { $0.totals.total > $1.totals.total }
            r.series = Array((r.dimensions["model"] ?? []).prefix(7).map(\.key))
        }

        if let daily = obj["daily"]?.array ?? obj["buckets"]?.array {
            r.buckets = daily.compactMap { el -> UsageBucketV2? in
                guard let b = el.object else { return nil }
                var bt = UsageTotalsV2()
                bt.input = countOf(b, "inputTokens") > 0 ? countOf(b, "inputTokens") : countOf(b, "input")
                bt.output = countOf(b, "outputTokens") > 0 ? countOf(b, "outputTokens") : countOf(b, "output")
                bt.total = countOf(b, "totalTokens") > 0 ? countOf(b, "totalTokens") : (countOf(b, "total") > 0 ? countOf(b, "total") : bt.input + bt.output)
                bt.requests = countOf(b, "requests")
                bt.cost = numOf(b, "costUsd") ?? numOf(b, "cost")
                let start = nonEmpty(b["date"]?.text) ?? nonEmpty(b["start"]?.text) ?? nonEmpty(b["label"]?.text) ?? ""
                return UsageBucketV2(start: start, totals: bt)
            }
        }
        return r
    }

    static func countOf(_ obj: [String: JSONValue], _ key: String) -> Int64 {
        guard let d = obj[key]?.double, d.isFinite, d > 0 else { return 0 }
        return Int64(d.rounded())
    }

    static func numOf(_ obj: [String: JSONValue], _ key: String) -> Double? {
        guard let d = obj[key]?.double, d.isFinite else { return nil }
        return d
    }

    private static func nonEmpty(_ s: String?) -> String? {
        guard let t = s?.trimmingCharacters(in: .whitespacesAndNewlines), !t.isEmpty else { return nil }
        return t
    }
}

public enum UsageFormatting {
    /// Matches Android `UsageModel.formatCount`: `1.23 万`, `12.3 万`, `1.23 亿`, `1.23 万亿` in zh; K/M/B/T in en.
    public static func formatCount(_ value: Int64, isZh: Bool) -> String {
        let neg = value < 0
        let absVal = Double(abs(value))
        let sign = neg ? "−" : ""
        if isZh {
            if absVal >= 1_000_000_000_000 {
                return "\(sign)\(compactDecimal(absVal / 1_000_000_000_000)) 万亿"
            }
            if absVal >= 100_000_000 {
                return "\(sign)\(compactDecimal(absVal / 100_000_000)) 亿"
            }
            if absVal >= 10_000 {
                return "\(sign)\(compactDecimal(absVal / 10_000)) 万"
            }
            return formatExactGrouped(value)
        }
        if absVal >= 1_000_000_000_000 {
            return "\(sign)\(compactDecimal(absVal / 1_000_000_000_000))T"
        }
        if absVal >= 1_000_000_000 {
            return "\(sign)\(compactDecimal(absVal / 1_000_000_000))B"
        }
        if absVal >= 1_000_000 {
            return "\(sign)\(compactDecimal(absVal / 1_000_000))M"
        }
        if absVal >= 1_000 {
            return "\(sign)\(compactDecimal(absVal / 1_000))K"
        }
        return formatExactGrouped(value)
    }

    private static func compactDecimal(_ scaled: Double) -> String {
        let raw = scaled < 10 ? String(format: "%.2f", scaled) : (scaled < 100 ? String(format: "%.1f", scaled) : String(format: "%.0f", scaled))
        if raw.contains(".") {
            return raw.replacingOccurrences(of: #"\.?0+$"#, with: "", options: .regularExpression)
        }
        return raw
    }

    /// Compact K/M/B abbreviation matching Web `formatTokenShort` (e.g. `850`, `3.9K`, `128K`, `1.2M`, `1.3B`).
    public static func formatTokenShort(_ value: Int64) -> String {
        let v = max(0, value)
        if v < 1_000 { return "\(v)" }
        if v >= 999_500_000 {
            let b = Double(v) / 1_000_000_000.0
            let raw = b >= 10 ? String(format: "%.0f", b.rounded()) : String(format: "%.1f", (b * 10.0).rounded() / 10.0)
            return "\(raw.replacingOccurrences(of: #"\.0$"#, with: "", options: .regularExpression))B"
        }
        if v >= 999_500 {
            let mib = Double(v) / 1_048_576.0
            if mib >= 1.0 && abs(mib - mib.rounded()) < 0.005 {
                return "\(Int(mib.rounded()))M"
            }
            let m = Double(v) / 1_000_000.0
            let raw = m >= 10 ? String(format: "%.0f", m.rounded()) : String(format: "%.1f", (m * 10.0).rounded() / 10.0)
            return "\(raw.replacingOccurrences(of: #"\.0$"#, with: "", options: .regularExpression))M"
        }
        let k = Double(v) / 1_000.0
        if k >= 100 { return "\(Int(k.rounded()))K" }
        let raw = String(format: "%.1f", (k * 10.0).rounded() / 10.0)
        return "\(raw.replacingOccurrences(of: #"\.0$"#, with: "", options: .regularExpression))K"
    }

    public static func formatExactGrouped(_ value: Int64) -> String {
        let nf = NumberFormatter()
        nf.numberStyle = .decimal
        nf.locale = Locale(identifier: "en_US_POSIX")
        return nf.string(from: NSNumber(value: value)) ?? "\(value)"
    }

    public static func formatDurationMs(_ ms: Double?) -> String {
        guard let ms, ms.isFinite, ms >= 0 else { return "—" }
        if ms < 1000 { return "\(Int(ms.rounded())) ms" }
        if ms < 60_000 {
            let sec = ms / 1000.0
            let s = sec < 10 ? String(format: "%.2f", sec) : String(format: "%.1f", sec)
            return "\(s.replacingOccurrences(of: #"\.?0+$"#, with: "", options: .regularExpression)) s"
        }
        let totalSec = Int((ms / 1000.0).rounded())
        return "\(totalSec / 60)m \(totalSec % 60)s"
    }

    public static func formatRate(_ tokPerSec: Double?) -> String {
        guard let tokPerSec, tokPerSec.isFinite, tokPerSec >= 0 else { return "—" }
        if tokPerSec >= 100 { return "\(Int(tokPerSec.rounded())) tok/s" }
        return String(format: "%.1f tok/s", tokPerSec)
    }

    public static func formatPercent(_ rate01: Double?) -> String {
        guard let rate01, rate01.isFinite else { return "—" }
        let pct = rate01 * 100.0
        if pct == 0 { return "0%" }
        if pct < 1 { return String(format: "%.1f%%", pct) }
        return String(format: "%.0f%%", pct)
    }

    public static func formatCost(_ cost: Double?, currency: String?) -> String {
        guard let cost, cost.isFinite else { return "—" }
        let symbol: String
        switch currency?.uppercased() {
        case "CNY": symbol = "¥"
        case "EUR": symbol = "€"
        case "GBP": symbol = "£"
        case "JPY": symbol = "¥"
        default: symbol = "$"
        }
        if cost <= 0 { return "\(symbol)0.00" }
        if cost < 0.01 { return String(format: "%@%.4f", symbol, cost) }
        return String(format: "%@%.2f", symbol, cost)
    }

    public static func formatChangePct(_ delta: Double?) -> String? {
        guard let delta, delta.isFinite else { return nil }
        let pct = delta * 100.0
        if abs(pct) < 0.5 { return "0%" }
        let sign = pct > 0 ? "+" : "−"
        return "\(sign)\(Int(abs(pct).rounded()))%"
    }

    public static func rangeLine(report: UsageReportV2, isZh: Bool) -> String {
        var parts: [String] = []
        if !report.from.isEmpty {
            if report.to.isEmpty || report.from == report.to {
                parts.append(report.from)
            } else {
                parts.append("\(report.from) – \(report.to)")
            }
        }
        if let pf = report.previousFrom, !pf.isEmpty {
            let pt = report.previousTo ?? pf
            let prevText = pf == pt ? pf : "\(pf) – \(pt)"
            parts.append(isZh ? "对比 \(prevText)" : "vs \(prevText)")
        }
        if !report.timeZone.isEmpty {
            parts.append(report.timeZone)
        }
        return parts.joined(separator: " · ")
    }

    public static func dimensionLabel(_ dim: String, isZh: Bool) -> String {
        switch dim {
        case "model": return isZh ? "模型" : "Model"
        case "provider": return isZh ? "服务商" : "Provider"
        case "profile": return isZh ? "配置" : "Profile"
        case "kind": return isZh ? "场景" : "Scene"
        case "role": return isZh ? "执行角色" : "Role"
        case "agent": return "Bot"
        case "user": return isZh ? "用户" : "User"
        case "status": return isZh ? "状态" : "Status"
        default: return dim
        }
    }

    public static func sceneLabel(_ key: String, isZh: Bool) -> String {
        switch key {
        case "chat", "message": return isZh ? "主线程对话" : "Main Chat"
        case "voice": return isZh ? "语音" : "Voice"
        case "routine", "cron": return isZh ? "定时任务" : "Routine"
        case "proactive": return isZh ? "主动互动" : "Proactive"
        case "suggestion": return isZh ? "输入建议" : "Suggestions"
        case "compaction", "compact", "summary": return isZh ? "压缩摘要" : "Compaction"
        case "title": return isZh ? "标题生成" : "Title"
        case "memory": return isZh ? "记忆整理" : "Memory"
        case "subagent", "worker": return isZh ? "工作子线程" : "Worker"
        case "decision", "classifier", "routing": return isZh ? "智能决策" : "Decision"
        case "sidecar": return isZh ? "旁路快回复" : "Quick Sidecar"
        case "review": return isZh ? "自动审查" : "Auto Review"
        case "image": return isZh ? "图像" : "Image"
        case UsageReportV2.noneKey: return isZh ? "未记录" : "Unrecorded"
        default: return key
        }
    }

    public static func statusLabel(_ status: String?, isZh: Bool) -> String {
        switch status?.lowercased() {
        case "ok", "success", "succeeded", "completed": return isZh ? "成功" : "OK"
        case "failed", "error": return isZh ? "失败" : "Failed"
        case "cancelled", "canceled": return isZh ? "已取消" : "Cancelled"
        default: return isZh ? "未记录" : "Unknown"
        }
    }

    public static func bucketShortLabel(_ start: String, unit: String) -> String {
        if unit == "hour" {
            if let tIdx = start.firstIndex(of: "T") {
                let after = start[start.index(after: tIdx)...]
                return String(after.prefix(5))
            }
            return String(start.suffix(5))
        }
        if unit == "month" {
            return String(start.prefix(7))
        }
        if start.count >= 10 {
            let idx = start.index(start.startIndex, offsetBy: 5)
            return String(start[idx..<start.index(start.startIndex, offsetBy: 10)])
        }
        return start
    }
}
