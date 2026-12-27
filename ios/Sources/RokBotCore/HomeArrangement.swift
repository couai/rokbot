import Foundation

// MARK: - Home Grouping & Arrangement (UX_SPEC §3.2)

public enum HomeGroupKey: String, Sendable, CaseIterable, Identifiable, Codable {
    case pending
    case running
    case unread
    case read

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .pending: return L10n.t("待处理", "Needs attention")
        case .running: return L10n.t("进行中", "In progress")
        case .unread: return L10n.t("未读", "Unread")
        case .read: return L10n.t("已读", "Read")
        }
    }
}

public struct HomeSectionGroup: Sendable, Identifiable, Equatable {
    public var key: HomeGroupKey
    public var agents: [AgentSummary]
    public var id: HomeGroupKey { key }

    public init(key: HomeGroupKey, agents: [AgentSummary]) {
        self.key = key
        self.agents = agents
    }
}

public struct SectionCollapseState: Sendable, Codable, Equatable {
    public var pending: Bool?
    public var running: Bool?
    public var unread: Bool?
    public var read: Bool?
    public var custom: [String: Bool]

    public init(pending: Bool? = nil, running: Bool? = nil, unread: Bool? = nil,
                read: Bool? = nil, custom: [String: Bool] = [:]) {
        self.pending = pending
        self.running = running
        self.unread = unread
        self.read = read
        self.custom = custom
    }

    public func isCollapsed(_ key: HomeGroupKey, rowCount: Int) -> Bool {
        switch key {
        case .pending: return pending ?? false
        case .running: return running ?? false
        case .unread: return unread ?? false
        case .read: return read ?? (rowCount > 20)
        }
    }

    public mutating func setCollapsed(_ key: HomeGroupKey, value: Bool) {
        switch key {
        case .pending: pending = value
        case .running: running = value
        case .unread: unread = value
        case .read: read = value
        }
    }

    public func isCustomCollapsed(_ sectionId: String) -> Bool {
        custom[sectionId] ?? false
    }

    public mutating func setCustomCollapsed(_ sectionId: String, value: Bool) {
        custom[sectionId] = value
    }
}

public enum HomeOfficialSectionKind: Sendable, Equatable {
    case pinned
    case custom(SidebarSection)
    case other
}

public struct HomeOfficialSection: Sendable, Identifiable, Equatable {
    public var id: String
    public var title: String
    public var kind: HomeOfficialSectionKind
    public var agents: [AgentSummary]

    public init(id: String, title: String, kind: HomeOfficialSectionKind, agents: [AgentSummary]) {
        self.id = id
        self.title = title
        self.kind = kind
        self.agents = agents
    }
}

public enum HomeListArrangement: String, Sendable, CaseIterable, Codable, Equatable {
    case lastMessage = "lastMessage"
    case official = "official"

    public static func normalized(_ raw: String?) -> HomeListArrangement {
        raw == HomeListArrangement.lastMessage.rawValue ? .lastMessage : .official
    }
}

public enum HomeArrangement {
    public static func groupFor(_ agent: AgentSummary) -> HomeGroupKey {
        if agent.pendingAction != nil || agent.awaitingUserResponse {
            return .pending
        }
        if agent.isRunning || agent.isComposingMessage || agent.hasActiveBackgroundWork {
            return .running
        }
        let messageNewerThanView = (agent.lastMessageAt ?? 0) > agent.lastViewedAt
        let botSpokeLast = agent.lastMessageAuthorId != "user" && agent.lastMessagePreviewSource != "user"
        if agent.hasUnread || agent.unreadCount > 0 || (messageNewerThanView && botSpokeLast) {
            return .unread
        }
        return .read
    }

    public static func shouldShowUnreadDot(_ agent: AgentSummary, groupKey: HomeGroupKey? = nil) -> Bool {
        let resolved = groupKey ?? groupFor(agent)
        guard resolved != .running && resolved != .pending else { return false }
        return resolved == .unread || agent.hasUnread || agent.unreadCount > 0
    }

    private static func sortAgents(_ items: inout [AgentSummary], pinOrder: [String: Int]) {
        items.sort { a, b in
            let pa = pinOrder[a.id]
            let pb = pinOrder[b.id]
            switch (pa, pb) {
            case let (.some(ia), .some(ib)):
                if ia != ib { return ia < ib }
            case (.some, .none):
                return true
            case (.none, .some):
                return false
            case (.none, .none):
                break
            }
            if a.sortTimestamp != b.sortTimestamp {
                return a.sortTimestamp > b.sortTimestamp
            }
            return a.id < b.id
        }
    }

    /// Flat default order: no status headers; pinned first (in pin order), then newest activity descending.
    public static func arrangeFlat(agents: [AgentSummary], pinnedIds: [String]) -> [AgentSummary] {
        let pinOrder = Dictionary(pinnedIds.enumerated().map { ($1, $0) }, uniquingKeysWith: { a, _ in a })
        var visible = agents.filter { !$0.isHiddenFromSidebar }
        sortAgents(&visible, pinOrder: pinOrder)
        return visible
    }

    /// Official BOT Grouping ("official"):
    /// - Collapsible `置顶` section (when any visible agent is pinned)
    /// - Each user custom section from `sidebarSections` (preserving section order)
    /// - `其他 Bot` section for all remaining ungrouped visible agents
    public static func arrangeOfficial(
        agents: [AgentSummary],
        pinnedIds: [String],
        sidebarSections: [SidebarSection]
    ) -> [HomeOfficialSection] {
        let pinOrder = Dictionary(pinnedIds.enumerated().map { ($1, $0) }, uniquingKeysWith: { a, _ in a })
        let visible = agents.filter { !$0.isHiddenFromSidebar }
        let visibleById = Dictionary(uniqueKeysWithValues: visible.map { ($0.id, $0) })

        var sections: [HomeOfficialSection] = []
        var placedIds = Set<String>()

        var pinnedAgents = visible.filter { pinOrder[$0.id] != nil }
        if !pinnedAgents.isEmpty {
            sortAgents(&pinnedAgents, pinOrder: pinOrder)
            for a in pinnedAgents { placedIds.insert(a.id) }
            sections.append(HomeOfficialSection(
                id: "pinned",
                title: L10n.t("置顶", "Pinned"),
                kind: .pinned,
                agents: pinnedAgents
            ))
        }

        for sec in sidebarSections {
            var secAgents: [AgentSummary] = []
            for aid in sec.agentIds {
                guard !placedIds.contains(aid), let agent = visibleById[aid] else { continue }
                secAgents.append(agent)
                placedIds.insert(aid)
            }
            sortAgents(&secAgents, pinOrder: [:])
            let normalizedTitle = sec.displayTitle
            sections.append(HomeOfficialSection(
                id: "section:\(sec.id)",
                title: normalizedTitle.isEmpty ? sec.id : normalizedTitle,
                kind: .custom(sec),
                agents: secAgents
            ))
        }

        var otherAgents = visible.filter { !placedIds.contains($0.id) }
        if !otherAgents.isEmpty {
            sortAgents(&otherAgents, pinOrder: [:])
            sections.append(HomeOfficialSection(
                id: "other",
                title: L10n.t("其他 Bot", "Other Bots"),
                kind: .other,
                agents: otherAgents
            ))
        }

        return sections
    }

    /// Groups and sorts agents per `UX_SPEC` §3.2 ("lastMessage"):
    /// - Hidden agents excluded
    /// - Empty groups omitted
    /// - Pinned agents sort first within their group (in pin order), then by `sortTimestamp` descending.
    public static func arrange(agents: [AgentSummary], pinnedIds: [String]) -> [HomeSectionGroup] {
        let pinOrder = Dictionary(pinnedIds.enumerated().map { ($1, $0) }, uniquingKeysWith: { a, _ in a })
        var buckets: [HomeGroupKey: [AgentSummary]] = [:]

        for agent in agents where !agent.isHiddenFromSidebar {
            let group = groupFor(agent)
            buckets[group, default: []].append(agent)
        }

        return HomeGroupKey.allCases.compactMap { key in
            guard var items = buckets[key], !items.isEmpty else { return nil }
            sortAgents(&items, pinOrder: pinOrder)
            return HomeSectionGroup(key: key, agents: items)
        }
    }

    public static func matchesUnreadFilter(_ agent: AgentSummary, filter: HomeUnreadFilter) -> Bool {
        switch filter {
        case .all:
            return true
        case .unread:
            let g = groupFor(agent)
            return g == .unread || g == .pending
        case .attention:
            return groupFor(agent) == .pending || agent.pendingAction != nil || agent.awaitingUserResponse
        }
    }
}

// MARK: - Home Unread Filter & Search Scoring (Round 7)

public enum HomeUnreadFilter: String, Sendable, CaseIterable, Identifiable, Codable {
    case all
    case unread
    case attention

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .all: return L10n.t("全部", "All")
        case .unread: return L10n.t("未读", "Unread")
        case .attention: return L10n.t("待处理", "Needs attention")
        }
    }
}

public enum HomeSearchFilter: String, Sendable, CaseIterable, Identifiable, Codable {
    case all
    case messages
    case bots
    case groups
    case files
    case routines
    case settings

    public var id: String { rawValue }

    public var label: String {
        switch self {
        case .all: return L10n.t("全部", "All")
        case .messages: return L10n.t("消息", "Messages")
        case .bots: return "Bots"
        case .groups: return L10n.t("群聊", "Group chats")
        case .files: return L10n.t("文件", "Files")
        case .routines: return L10n.t("定时任务", "Routines")
        case .settings: return L10n.t("设置", "Settings")
        }
    }
}

public struct SearchHighlightSpan: Sendable, Hashable, Equatable {
    public let start: Int
    public let end: Int // inclusive character index

    public init(start: Int, end: Int) {
        self.start = start
        self.end = end
    }
}

/// Locale-friendly NFKD/lowercase search normalization, multi-term scoring, highlight-span extraction,
/// and direction-aware hit titles matching Android `SearchScoring`.
public enum SearchScoring {
    public static func normalize(_ raw: String) -> String {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return "" }
        let decomposed = trimmed.decomposedStringWithCompatibilityMapping
        var stripped = String.UnicodeScalarView()
        stripped.reserveCapacity(decomposed.unicodeScalars.count)
        for scalar in decomposed.unicodeScalars {
            if scalar.properties.generalCategory == .nonspacingMark { continue }
            stripped.append(scalar)
        }
        return String(stripped)
            .lowercased()
            .split(whereSeparator: { $0.isWhitespace })
            .joined(separator: " ")
    }

    public static func tokenize(_ query: String) -> [String] {
        let norm = normalize(query)
        guard !norm.isEmpty else { return [] }
        var seen = Set<String>()
        var result: [String] = []
        for token in norm.split(separator: " ").map(String.init) where !token.isEmpty {
            if seen.insert(token).inserted {
                result.append(token)
            }
        }
        return result
    }

    public static func isSameQuery(_ a: String?, _ b: String?) -> Bool {
        normalize(a ?? "") == normalize(b ?? "")
    }

    /// Scores a target string against query terms (all terms must appear).
    /// Exact = 1000, prefix = 600, word-boundary = 400, substring = 200.
    public static func score(_ target: String, terms: [String]) -> Int {
        guard !terms.isEmpty else { return 1 }
        let norm = normalize(target)
        guard !norm.isEmpty else { return 0 }
        var total = 0
        for term in terms {
            guard let range = norm.range(of: term) else { return 0 }
            if norm == term {
                total += 1000
            } else if range.lowerBound == norm.startIndex {
                total += 600
            } else {
                let prevIdx = norm.index(before: range.lowerBound)
                let prevChar = norm[prevIdx]
                if !prevChar.isLetter && !prevChar.isNumber {
                    total += 400
                } else {
                    total += 200
                }
            }
        }
        return total / terms.count
    }

    /// Weighted field scoring with cross-field combined fallback for multi-term queries.
    public static func scoreFields(_ fields: [(text: String, weight: Int)], terms: [String]) -> Int {
        guard !terms.isEmpty else { return 1 }
        var best = 0
        for (text, weight) in fields {
            let s = score(text, terms: terms)
            if s > 0 {
                best = max(best, s * weight)
            }
        }
        if best > 0 { return best }
        let combined = fields.map(\.text).joined(separator: " ")
        return score(combined, terms: terms)
    }

    public static func rankAgents(
        _ agents: [AgentSummary],
        pinnedIds: [String],
        query: String,
        filter: HomeSearchFilter = .all
    ) -> [AgentSummary] {
        let scoped: [AgentSummary]
        switch filter {
        case .bots: scoped = agents.filter { !$0.isGroup }
        case .groups: scoped = agents.filter { $0.isGroup }
        case .all: scoped = agents
        default: scoped = []
        }
        let pinOrder = Dictionary(pinnedIds.enumerated().map { ($1, $0) }, uniquingKeysWith: { a, _ in a })
        let terms = tokenize(query)
        if terms.isEmpty {
            return scoped.sorted { a, b in
                if a.isHiddenFromSidebar != b.isHiddenFromSidebar {
                    return !a.isHiddenFromSidebar
                }
                let pa = pinOrder[a.id]
                let pb = pinOrder[b.id]
                switch (pa, pb) {
                case let (.some(ia), .some(ib)): if ia != ib { return ia < ib }
                case (.some, .none): return true
                case (.none, .some): return false
                case (.none, .none): break
                }
                return a.sortTimestamp > b.sortTimestamp
            }
        }
        return scoped.compactMap { agent -> (AgentSummary, Int)? in
            let fields: [(text: String, weight: Int)] = [
                (agent.name, 4),
                (agent.title, 2),
                (agent.description, 1),
                (agent.id, 1),
            ]
            let exact = scoreFields(fields, terms: terms)
            let s = exact > 0 ? exact : fuzzyScoreFields(fields, query: query)
            return s > 0 ? (agent, s) : nil
        }
        .sorted { lhs, rhs in
            if lhs.1 != rhs.1 { return lhs.1 > rhs.1 }
            let pa = pinOrder[lhs.0.id]
            let pb = pinOrder[rhs.0.id]
            switch (pa, pb) {
            case let (.some(ia), .some(ib)): if ia != ib { return ia < ib }
            case (.some, .none): return true
            case (.none, .some): return false
            case (.none, .none): break
            }
            return lhs.0.sortTimestamp > rhs.0.sortTimestamp
        }
        .map(\.0)
    }

    /// Finds merged, case- & diacritic-insensitive highlight spans in original `text` (Character indices).
    public static func findHighlightSpans(in text: String, query: String) -> [SearchHighlightSpan] {
        let terms = tokenize(query)
        guard !text.isEmpty, !terms.isEmpty else { return [] }

        let origChars = Array(text)
        var normScalars: [Character] = []
        var indexMap: [Int] = []
        normScalars.reserveCapacity(origChars.count)
        indexMap.reserveCapacity(origChars.count)

        for (i, ch) in origChars.enumerated() {
            let piece = String(ch).decomposedStringWithCompatibilityMapping
            for scalar in piece.unicodeScalars {
                if scalar.properties.generalCategory == .nonspacingMark { continue }
                for lowerCh in String(scalar).lowercased() {
                    normScalars.append(lowerCh)
                    indexMap.append(i)
                }
            }
        }
        guard !normScalars.isEmpty else { return [] }
        let normStr = String(normScalars)

        var rawSpans: [SearchHighlightSpan] = []
        for term in terms {
            let termChars = Array(term)
            guard !termChars.isEmpty, termChars.count <= normScalars.count else { continue }
            var searchStart = normStr.startIndex
            while searchStart < normStr.endIndex,
                  let found = normStr.range(of: term, range: searchStart..<normStr.endIndex) {
                let startOffset = normStr.distance(from: normStr.startIndex, to: found.lowerBound)
                let endOffset = min(indexMap.count - 1, normStr.distance(from: normStr.startIndex, to: found.upperBound) - 1)
                if startOffset < indexMap.count && endOffset >= startOffset {
                    let origStart = indexMap[startOffset]
                    let origEnd = indexMap[endOffset]
                    if origStart >= 0 && origEnd >= origStart && origEnd < origChars.count {
                        rawSpans.append(SearchHighlightSpan(start: origStart, end: origEnd))
                    }
                }
                searchStart = found.upperBound
            }
        }
        guard !rawSpans.isEmpty else { return [] }
        rawSpans.sort { a, b in a.start != b.start ? a.start < b.start : a.end < b.end }
        var merged: [SearchHighlightSpan] = []
        var current = rawSpans[0]
        for next in rawSpans.dropFirst() {
            if next.start <= current.end + 1 {
                current = SearchHighlightSpan(start: current.start, end: max(current.end, next.end))
            } else {
                merged.append(current)
                current = next
            }
        }
        merged.append(current)
        return merged
    }

    /// Convenience converting character highlight spans directly into `Range<String.Index>` on `text`.
    public static func findHighlightRanges(in text: String, query: String) -> [Range<String.Index>] {
        let spans = findHighlightSpans(in: text, query: query)
        return spans.compactMap { span in
            guard let startIdx = text.index(text.startIndex, offsetBy: span.start, limitedBy: text.endIndex),
                  let endIdx = text.index(text.startIndex, offsetBy: span.end + 1, limitedBy: text.endIndex),
                  startIdx < endIdx else { return nil }
            return startIdx..<endIdx
        }
    }

    /// Direction-aware title for search message hits ("You to Bot" / "Bot to you" / "You in Group" / "In Group").
    public static func formatMessageHitTitle(hit: SearchAgentHit, agent: AgentSummary?, isZh: Bool = L10n.isChinese) -> String {
        let botName: String = {
            if let n = agent?.name, !n.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return n }
            if let n = hit.agentName, !n.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return n }
            return hit.agentId.isEmpty ? "Bot" : hit.agentId
        }()
        let isUser = hit.role?.lowercased() == "user"
        let isGroup = agent?.isGroup == true
        switch (isGroup, isUser) {
        case (true, true): return isZh ? "你在 \(botName) 中" : "You in \(botName)"
        case (true, false): return isZh ? "在 \(botName) 中" : "In \(botName)"
        case (false, true): return isZh ? "你发给 \(botName)" : "You to \(botName)"
        case (false, false): return isZh ? "\(botName) 发给你" : "\(botName) to you"
        }
    }

    public static func dedupMessageHits(existing: [SearchAgentHit], incoming: [SearchAgentHit]) -> [SearchAgentHit] {
        var seen = Set<String>()
        var out: [SearchAgentHit] = []
        for hit in existing + incoming {
            let key = "\(hit.agentId):\(hit.entryId ?? hit.seq.map { String(Int($0)) } ?? String(hit.snippet.hashValue))"
            if seen.insert(key).inserted {
                out.append(hit)
            }
        }
        return out
    }

    public static func dedupFileHits(existing: [SearchMediaHit], incoming: [SearchMediaHit]) -> [SearchMediaHit] {
        var seen = Set<String>()
        var out: [SearchMediaHit] = []
        for hit in existing + incoming {
            let key = "\(hit.agentId):\(hit.entryId):\(hit.path.isEmpty ? hit.fileName : hit.path)"
            if seen.insert(key).inserted {
                out.append(hit)
            }
        }
        return out
    }
}
