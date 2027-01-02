import Foundation

// MARK: - Markdown Callout Parser

public enum MarkdownCalloutKind: String, Sendable, Equatable, CaseIterable {
    case note
    case tip
    case important
    case warning
    case caution

    public var labelZh: String {
        switch self {
        case .note: return "说明"
        case .tip: return "提示"
        case .important: return "重要"
        case .warning: return "注意"
        case .caution: return "警告"
        }
    }

    public var labelEn: String {
        switch self {
        case .note: return "Note"
        case .tip: return "Tip"
        case .important: return "Important"
        case .warning: return "Warning"
        case .caution: return "Caution"
        }
    }

    public var sfSymbol: String {
        switch self {
        case .note: return "info.circle.fill"
        case .tip: return "lightbulb.fill"
        case .important: return "sparkles"
        case .warning: return "exclamationmark.triangle.fill"
        case .caution: return "shield.lefthalf.filled"
        }
    }
}

public func parseMarkdownCalloutPrefix(_ text: String) -> (kind: MarkdownCalloutKind, body: String)? {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.hasPrefix("[!"),
          let closeIdx = trimmed.firstIndex(of: "]") else {
        return nil
    }
    let tagStart = trimmed.index(trimmed.startIndex, offsetBy: 2)
    guard tagStart < closeIdx else { return nil }
    let rawTag = String(trimmed[tagStart..<closeIdx]).lowercased()
    guard let kind = MarkdownCalloutKind(rawValue: rawTag) else { return nil }
    let afterBracket = trimmed[trimmed.index(after: closeIdx)...]
    let body = afterBracket.trimmingCharacters(in: .whitespacesAndNewlines)
    return (kind, body)
}

// MARK: - Shared Card Value Structs

public struct CardMetricItem: Sendable, Equatable {
    public var label: String
    public var value: String
    public var delta: String?
    public var trend: String?
    public var unit: String?

    public init(label: String, value: String, delta: String? = nil, trend: String? = nil, unit: String? = nil) {
        self.label = label
        self.value = value
        self.delta = delta
        self.trend = trend
        self.unit = unit
    }
}

public struct CardFactItem: Sendable, Equatable {
    public var label: String
    public var value: String

    public init(label: String, value: String) {
        self.label = label
        self.value = value
    }
}

public struct CardBulletItem: Sendable, Equatable {
    public var label: String?
    public var text: String

    public init(label: String? = nil, text: String) {
        self.label = label
        self.text = text
    }
}

public struct CardStepItem: Sendable, Equatable {
    public var title: String
    public var detail: String?
    public var status: String
    public var meta: String?
    public var duration: String?

    public init(title: String, detail: String? = nil, status: String = "pending", meta: String? = nil, duration: String? = nil) {
        self.title = title
        self.detail = detail
        self.status = status
        self.meta = meta
        self.duration = duration
    }
}

public struct CardActionItem: Sendable, Equatable {
    public var label: String
    public var url: String?
    public var prompt: String?
    public var style: String?

    public init(label: String, url: String? = nil, prompt: String? = nil, style: String? = nil) {
        self.label = label
        self.url = url
        self.prompt = prompt
        self.style = style
    }
}

private enum UniversalCardParseHelpers {
    static func stringified(_ value: JSONValue?) -> String? {
        guard let value else { return nil }
        if let s = value.text, !s.isEmpty { return s }
        if let b = value.bool { return b ? "true" : "false" }
        if let i = value.int { return "\(i)" }
        if let d = value.double {
            return abs(d.rounded() - d) < 0.005 ? "\(Int(d.rounded()))" : String(format: "%.2f", d)
        }
        return nil
    }

    static func metrics(from value: JSONValue?) -> [CardMetricItem] {
        (value?.array ?? []).compactMap { obj in
            guard let label = obj["label"]?.text, !label.isEmpty,
                  let val = stringified(obj["value"]) else { return nil }
            return CardMetricItem(
                label: label,
                value: val,
                delta: obj["delta"]?.text,
                trend: obj["trend"]?.text,
                unit: obj["unit"]?.text
            )
        }
    }

    static func facts(from value: JSONValue?) -> [CardFactItem] {
        (value?.array ?? []).compactMap { obj in
            guard let label = obj["label"]?.text, !label.isEmpty,
                  let val = stringified(obj["value"]) else { return nil }
            return CardFactItem(label: label, value: val)
        }
    }

    static func bullets(from value: JSONValue?) -> [CardBulletItem] {
        (value?.array ?? []).compactMap { item in
            if let s = item.text, !s.isEmpty {
                return CardBulletItem(text: s)
            }
            if let t = item["text"]?.text, !t.isEmpty {
                return CardBulletItem(label: item["label"]?.text, text: t)
            }
            return nil
        }
    }

    static func steps(from value: JSONValue?) -> [CardStepItem] {
        (value?.array ?? []).compactMap { obj in
            guard let title = obj["title"]?.text, !title.isEmpty else { return nil }
            return CardStepItem(
                title: title,
                detail: obj["detail"]?.text,
                status: obj["status"]?.text ?? "pending",
                meta: obj["meta"]?.text,
                duration: obj["duration"]?.text
            )
        }
    }

    static func actions(from value: JSONValue?) -> [CardActionItem] {
        (value?.array ?? []).compactMap { obj in
            guard let label = obj["label"]?.text, !label.isEmpty else { return nil }
            return CardActionItem(
                label: label,
                url: obj["url"]?.text,
                prompt: obj["prompt"]?.text,
                style: obj["style"]?.text
            )
        }
    }

    static func strings(from value: JSONValue?) -> [String] {
        (value?.array ?? []).compactMap { $0.text }.filter { !$0.isEmpty }
    }
}

// MARK: - 1. SummaryCardData

public struct SummaryCardData: Sendable, Equatable {
    public var title: String?
    public var subtitle: String?
    public var badge: String?
    public var tone: String?
    public var headline: String?
    public var body: String?
    public var metrics: [CardMetricItem]
    public var bullets: [CardBulletItem]
    public var facts: [CardFactItem]
    public var tags: [String]
    public var footer: String?
    public var actions: [CardActionItem]

    public static func extract(from text: String, raw: JSONValue) -> SummaryCardData? {
        guard let (type, data, env) = RichCardAliasHelper.unwrapCardPayload(from: text, raw: raw),
              type == "summary" else { return nil }
        return SummaryCardData(
            title: env["title"]?.text ?? data["title"]?.text,
            subtitle: env["subtitle"]?.text ?? data["subtitle"]?.text,
            badge: data["badge"]?.text,
            tone: data["tone"]?.text,
            headline: data["headline"]?.text,
            body: data["body"]?.text ?? env["summary"]?.text,
            metrics: UniversalCardParseHelpers.metrics(from: data["metrics"]),
            bullets: UniversalCardParseHelpers.bullets(from: data["bullets"]),
            facts: UniversalCardParseHelpers.facts(from: data["facts"]),
            tags: UniversalCardParseHelpers.strings(from: data["tags"]),
            footer: data["footer"]?.text,
            actions: UniversalCardParseHelpers.actions(from: data["actions"])
        )
    }
}

// MARK: - 2. ComparisonCardData

public struct ComparisonOptionData: Sendable, Equatable {
    public var name: String
    public var subtitle: String?
    public var badge: String?
    public var recommended: Bool
    public var price: String?
    public var score: String?
    public var pros: [String]
    public var cons: [String]
}

public struct ComparisonCriteriaRowData: Sendable, Equatable {
    public var key: String
    public var label: String
    public var values: [String]
}

public struct ComparisonCardData: Sendable, Equatable {
    public var title: String?
    public var subtitle: String?
    public var options: [ComparisonOptionData]
    public var criteria: [ComparisonCriteriaRowData]
    public var verdict: String?
    public var tags: [String]

    public static func extract(from text: String, raw: JSONValue) -> ComparisonCardData? {
        guard let (type, data, env) = RichCardAliasHelper.unwrapCardPayload(from: text, raw: raw),
              type == "comparison" else { return nil }
        let opts: [ComparisonOptionData] = (data["options"]?.array ?? []).compactMap { obj in
            guard let name = obj["name"]?.text, !name.isEmpty else { return nil }
            return ComparisonOptionData(
                name: name,
                subtitle: obj["subtitle"]?.text,
                badge: obj["badge"]?.text,
                recommended: obj["recommended"]?.bool ?? false,
                price: UniversalCardParseHelpers.stringified(obj["price"]),
                score: UniversalCardParseHelpers.stringified(obj["score"]),
                pros: UniversalCardParseHelpers.strings(from: obj["pros"]),
                cons: UniversalCardParseHelpers.strings(from: obj["cons"])
            )
        }
        guard !opts.isEmpty else { return nil }
        let crit: [ComparisonCriteriaRowData] = (data["criteria"]?.array ?? []).compactMap { obj in
            guard let key = obj["key"]?.text, let label = obj["label"]?.text else { return nil }
            var vals: [String] = []
            if let arr = obj["values"]?.array {
                vals = arr.map { v in
                    if let b = v.bool { return b ? "✓" : "—" }
                    return UniversalCardParseHelpers.stringified(v) ?? "—"
                }
            } else if let map = obj["values"]?.object {
                vals = opts.map { opt in
                    let v = map[opt.name]
                    if let b = v?.bool { return b ? "✓" : "—" }
                    return UniversalCardParseHelpers.stringified(v) ?? "—"
                }
            }
            return ComparisonCriteriaRowData(key: key, label: label, values: vals)
        }
        return ComparisonCardData(
            title: env["title"]?.text ?? data["title"]?.text,
            subtitle: env["subtitle"]?.text ?? data["subtitle"]?.text,
            options: opts,
            criteria: crit,
            verdict: data["verdict"]?.text,
            tags: UniversalCardParseHelpers.strings(from: data["tags"])
        )
    }
}

// MARK: - 3. StepsCardData

public struct StepsCardData: Sendable, Equatable {
    public var title: String?
    public var subtitle: String?
    public var progressPct: Int
    public var steps: [CardStepItem]
    public var footer: String?

    public static func extract(from text: String, raw: JSONValue) -> StepsCardData? {
        guard let (type, data, env) = RichCardAliasHelper.unwrapCardPayload(from: text, raw: raw),
              type == "steps" else { return nil }
        let items = UniversalCardParseHelpers.steps(from: data["steps"])
        guard !items.isEmpty else { return nil }
        let done = items.filter { $0.status == "done" }.count
        let pct = data["progressPct"]?.int
            ?? data["progressPct"]?.double.map { Int($0.rounded()) }
            ?? Int((Double(done) / Double(max(1, items.count))) * 100.0)
        return StepsCardData(
            title: env["title"]?.text ?? data["title"]?.text,
            subtitle: env["subtitle"]?.text ?? data["subtitle"]?.text,
            progressPct: max(0, min(100, pct)),
            steps: items,
            footer: data["footer"]?.text
        )
    }
}

// MARK: - 4. CalloutCardData

public struct CalloutCardData: Sendable, Equatable {
    public var title: String?
    public var subtitle: String?
    public var tone: String
    public var badge: String?
    public var body: String
    public var facts: [CardFactItem]
    public var tags: [String]
    public var actionLabel: String?
    public var actionUrl: String?

    public static func extract(from text: String, raw: JSONValue) -> CalloutCardData? {
        guard let (type, data, env) = RichCardAliasHelper.unwrapCardPayload(from: text, raw: raw),
              type == "callout" else { return nil }
        let body = data["body"]?.text ?? env["summary"]?.text ?? ""
        return CalloutCardData(
            title: env["title"]?.text ?? data["title"]?.text,
            subtitle: env["subtitle"]?.text ?? data["subtitle"]?.text,
            tone: data["tone"]?.text ?? "info",
            badge: data["badge"]?.text,
            body: body,
            facts: UniversalCardParseHelpers.facts(from: data["facts"]),
            tags: UniversalCardParseHelpers.strings(from: data["tags"]),
            actionLabel: data["actionLabel"]?.text,
            actionUrl: data["actionUrl"]?.text
        )
    }
}

// MARK: - 5. BentoCardData

public enum BentoBlockData: Sendable, Equatable {
    case header(title: String, subtitle: String?, badge: String?, tone: String?)
    case metrics([CardMetricItem])
    case kv([CardFactItem])
    case list(items: [CardBulletItem], ordered: Bool)
    case callout(tone: String, title: String?, body: String)
    case steps([CardStepItem])
    case tags([String])
    case text(content: String, muted: Bool)
    case divider
    case actions([CardActionItem])
}

public struct BentoCardData: Sendable, Equatable {
    public var title: String?
    public var subtitle: String?
    public var blocks: [BentoBlockData]

    public static func extract(from text: String, raw: JSONValue) -> BentoCardData? {
        guard let (type, data, env) = RichCardAliasHelper.unwrapCardPayload(from: text, raw: raw),
              type == "bento" else { return nil }
        let blocks: [BentoBlockData] = (data["blocks"]?.array ?? []).prefix(24).compactMap { obj in
            switch (obj["type"]?.text ?? "").lowercased() {
            case "header":
                guard let t = obj["title"]?.text, !t.isEmpty else { return nil }
                return .header(title: t, subtitle: obj["subtitle"]?.text, badge: obj["badge"]?.text, tone: obj["tone"]?.text)
            case "metrics":
                return .metrics(UniversalCardParseHelpers.metrics(from: obj["items"]))
            case "kv":
                return .kv(UniversalCardParseHelpers.facts(from: obj["items"]))
            case "list":
                return .list(items: UniversalCardParseHelpers.bullets(from: obj["items"]), ordered: obj["ordered"]?.bool ?? false)
            case "callout":
                return .callout(tone: obj["tone"]?.text ?? "info", title: obj["title"]?.text, body: obj["body"]?.text ?? obj["content"]?.text ?? "")
            case "steps":
                return .steps(UniversalCardParseHelpers.steps(from: obj["items"]))
            case "tags":
                return .tags(UniversalCardParseHelpers.strings(from: obj["items"]))
            case "text":
                return .text(content: obj["content"]?.text ?? obj["body"]?.text ?? "", muted: obj["muted"]?.bool ?? false)
            case "divider":
                return .divider
            case "actions":
                return .actions(UniversalCardParseHelpers.actions(from: obj["items"]))
            default:
                return nil
            }
        }
        guard !blocks.isEmpty else { return nil }
        return BentoCardData(
            title: env["title"]?.text ?? data["title"]?.text,
            subtitle: env["subtitle"]?.text ?? data["subtitle"]?.text,
            blocks: blocks
        )
    }
}

// MARK: - 6. HtmlCardData

public struct HtmlCardData: Sendable, Equatable {
    public var title: String
    public var subtitle: String?
    public var html: String
    public var interactive: Bool
    public var mode: String
    public var previewImagePath: String?
    public var previewImageUrl: String?
    public var snapshotEngine: String?
    public var canvasId: String?
    public var url: String?
    public var status: String?

    public static func extract(from text: String, raw: JSONValue) -> HtmlCardData? {
        guard let (type, data, env) = RichCardAliasHelper.unwrapCardPayload(from: text, raw: raw),
              type == "html-card" else { return nil }
        let html = data["html"]?.text ?? ""
        let rawMode = data["mode"]?.text?.lowercased()
        let explicitInteractive = data["interactive"]?.bool
        let interactive: Bool
        if let explicitInteractive {
            interactive = explicitInteractive
        } else if rawMode == "static" {
            interactive = false
        } else if rawMode == "interactive" {
            interactive = true
        } else {
            let lower = html.lowercased()
            interactive = lower.contains("<script") || lower.contains("<canvas") || lower.contains("<form") || lower.contains("onclick=")
        }
        return HtmlCardData(
            title: env["title"]?.text ?? data["title"]?.text ?? "HTML Card",
            subtitle: env["subtitle"]?.text ?? data["subtitle"]?.text ?? env["summary"]?.text,
            html: html,
            interactive: interactive,
            mode: interactive ? "interactive" : "static",
            previewImagePath: data["previewImagePath"]?.text,
            previewImageUrl: data["previewImageUrl"]?.text,
            snapshotEngine: data["snapshotEngine"]?.text,
            canvasId: data["canvasId"]?.text,
            url: data["url"]?.text,
            status: data["status"]?.text
        )
    }
}

// MARK: - 7. DocumentCardData

public struct DocumentCardData: Sendable, Equatable {
    public var title: String
    public var subtitle: String?
    public var path: String
    public var fileName: String
    public var mimeType: String
    public var pageCount: Int?
    public var sizeBytes: Int?
    public var preset: String?
    public var pageSize: String?
    public var engine: String?
    public var excerpt: String?
    public var highlights: [String]
    public var previewImagePath: String?
    public var url: String?

    public static func extract(from text: String, raw: JSONValue) -> DocumentCardData? {
        guard let (type, data, env) = RichCardAliasHelper.unwrapCardPayload(from: text, raw: raw),
              type == "document-card" else { return nil }
        let fileName = data["fileName"]?.text ?? env["title"]?.text ?? "document.pdf"
        let path = data["path"]?.text ?? ""
        return DocumentCardData(
            title: env["title"]?.text ?? data["title"]?.text ?? fileName,
            subtitle: env["subtitle"]?.text ?? data["subtitle"]?.text,
            path: path,
            fileName: fileName,
            mimeType: data["mimeType"]?.text ?? "application/pdf",
            pageCount: data["pageCount"]?.int,
            sizeBytes: data["sizeBytes"]?.int,
            preset: data["preset"]?.text,
            pageSize: data["pageSize"]?.text,
            engine: data["engine"]?.text,
            excerpt: data["excerpt"]?.text ?? env["summary"]?.text,
            highlights: UniversalCardParseHelpers.strings(from: data["highlights"]),
            previewImagePath: data["previewImagePath"]?.text,
            url: data["url"]?.text
        )
    }
}
