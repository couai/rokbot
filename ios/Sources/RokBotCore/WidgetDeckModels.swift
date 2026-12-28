import Foundation

// MARK: - Smart Home-Screen Widget Deck Models (GET /local/widget/deck)

public enum WidgetDeckTier: String, Sendable, Codable, Equatable {
    case attention
    case running
    case unread
    case scene
    case frequent
}

public enum WidgetDeckStatusKind: String, Sendable, Codable, Equatable {
    case pending
    case running
    case unread
    case idle
}

public struct WidgetDeckProgress: Sendable, Codable, Equatable {
    public var done: Int
    public var total: Int
    public var open: Int?
    public var currentStep: String?
    public var kind: String?
    public var lane: String?
    public var runningWorkers: Int?
    public var runningJobs: Int?
    public var workerModel: String?
    public var startedAtMs: Double?
    public var planStatus: String?
    public var goalRound: Int?
    public var goalMaxRounds: Int?

    public init(
        done: Int,
        total: Int,
        open: Int? = nil,
        currentStep: String? = nil,
        kind: String? = nil,
        lane: String? = nil,
        runningWorkers: Int? = nil,
        runningJobs: Int? = nil,
        workerModel: String? = nil,
        startedAtMs: Double? = nil,
        planStatus: String? = nil,
        goalRound: Int? = nil,
        goalMaxRounds: Int? = nil
    ) {
        self.done = done
        self.total = total
        self.open = open
        self.currentStep = currentStep
        self.kind = kind
        self.lane = lane
        self.runningWorkers = runningWorkers
        self.runningJobs = runningJobs
        self.workerModel = workerModel
        self.startedAtMs = startedAtMs
        self.planStatus = planStatus
        self.goalRound = goalRound
        self.goalMaxRounds = goalMaxRounds
    }
}

public struct WidgetDeckCounts: Sendable, Codable, Equatable {
    public var total: Int
    public var attention: Int
    public var running: Int
    public var unread: Int

    public init(total: Int = 0, attention: Int = 0, running: Int = 0, unread: Int = 0) {
        self.total = total
        self.attention = attention
        self.running = running
        self.unread = unread
    }
}

public struct WidgetDeckItem: Sendable, Codable, Equatable, Identifiable {
    public var id: String { agentId }
    public var agentId: String
    public var name: String
    public var title: String
    public var isGroup: Bool
    public var avatarShape: String
    public var avatarColor: String
    public var avatarUrl: String?
    public var tier: WidgetDeckTier
    public var statusKind: WidgetDeckStatusKind
    public var reasonCode: String
    public var reasonLabelZh: String
    public var reasonLabelEn: String
    public var preview: String
    public var score: Double
    public var relevanceScore: Double
    public var progress: WidgetDeckProgress?
    public var unreadCount: Int
    public var lastActivityAtMs: Double
    public var voiceEnabled: Bool
    public var deepLink: String
    public var voiceDeepLink: String?

    public init(
        agentId: String,
        name: String,
        title: String = "",
        isGroup: Bool = false,
        avatarShape: String = "blob",
        avatarColor: String = "blue",
        avatarUrl: String? = nil,
        tier: WidgetDeckTier = .frequent,
        statusKind: WidgetDeckStatusKind = .idle,
        reasonCode: String = "recent",
        reasonLabelZh: String = "常用",
        reasonLabelEn: String = "Recent",
        preview: String = "",
        score: Double = 0,
        relevanceScore: Double = 25,
        progress: WidgetDeckProgress? = nil,
        unreadCount: Int = 0,
        lastActivityAtMs: Double = 0,
        voiceEnabled: Bool = true,
        deepLink: String,
        voiceDeepLink: String? = nil
    ) {
        self.agentId = agentId
        self.name = name
        self.title = title
        self.isGroup = isGroup
        self.avatarShape = avatarShape
        self.avatarColor = avatarColor
        self.avatarUrl = avatarUrl
        self.tier = tier
        self.statusKind = statusKind
        self.reasonCode = reasonCode
        self.reasonLabelZh = reasonLabelZh
        self.reasonLabelEn = reasonLabelEn
        self.preview = preview
        self.score = score
        self.relevanceScore = relevanceScore
        self.progress = progress
        self.unreadCount = unreadCount
        self.lastActivityAtMs = lastActivityAtMs
        self.voiceEnabled = voiceEnabled
        self.deepLink = deepLink
        self.voiceDeepLink = voiceDeepLink
    }

    public func localizedReason(isChinese: Bool) -> String {
        isChinese ? reasonLabelZh : reasonLabelEn
    }

    public func displayReason(isChinese: Bool) -> String {
        TaskDescriptionFormatter.sanitizeWidgetReasonLabel(
            rawZh: reasonLabelZh,
            rawEn: reasonLabelEn,
            isChinese: isChinese,
            statusKind: statusKind,
            progress: progress
        )
    }

    public func displayPreview(isChinese: Bool, fallbackUserTask: String? = nil) -> String {
        TaskDescriptionFormatter.sanitizeWidgetPreview(
            raw: preview,
            progress: progress,
            fallbackUserTask: fallbackUserTask,
            statusKind: statusKind,
            isChinese: isChinese
        )
    }

    public func compactStatusLabel(isChinese: Bool) -> String {
        if progress?.planStatus == "awaiting_approval" {
            return isChinese ? "计划待审" : "Review plan"
        }
        if statusKind == .running {
            if progress?.lane == "worker" {
                return isChinese ? "后台处理" : "In bg"
            }
            if let p = progress, TaskDescriptionFormatter.hasGenuineOpenTaskRatio(done: p.done, total: p.total, open: p.open) {
                return "\(p.done)/\(p.total)"
            }
            if let maxR = progress?.goalMaxRounds, maxR > 0 {
                return isChinese ? "推进目标" : "On goal"
            }
            let tag = TaskDescriptionFormatter.extractCapsuleShortText(
                headline: progress?.currentStep ?? preview,
                liveAction: progress?.currentStep,
                isChinese: isChinese,
                maxChars: 5
            )
            if !tag.isEmpty && tag != "处理中" && tag != "Working" {
                return tag
            }
            return isChinese ? "处理中" : "Active"
        }
        switch statusKind {
        case .pending: return isChinese ? "待确认" : "Action"
        case .running: return isChinese ? "处理中" : "Active"
        case .unread: return isChinese ? "未读" : "Unread"
        case .idle: return displayReason(isChinese: isChinese)
        }
    }

    public var chatURL: URL? {
        URL(string: deepLink)
    }

    public var voiceURL: URL? {
        guard voiceEnabled, let raw = voiceDeepLink else { return nil }
        return URL(string: raw)
    }
}

public struct WidgetDeckSnapshot: Sendable, Codable, Equatable {
    public var v: Int
    public var isPaired: Bool
    public var generatedAtMs: Double
    public var suggestedRefreshSec: Int
    public var context: String
    public var timeBucket: String
    public var desktopActive: Bool
    public var counts: WidgetDeckCounts
    public var hero: WidgetDeckItem?
    public var quickJump: [WidgetDeckItem]
    public var items: [WidgetDeckItem]
    public var rotationIndex: Int
    public var rotationTotal: Int

    public init(
        v: Int = 1,
        isPaired: Bool = true,
        generatedAtMs: Double = Date().timeIntervalSince1970 * 1000,
        suggestedRefreshSec: Int = 1200,
        context: String = "default",
        timeBucket: String = "workday",
        desktopActive: Bool = false,
        counts: WidgetDeckCounts = WidgetDeckCounts(),
        hero: WidgetDeckItem? = nil,
        quickJump: [WidgetDeckItem] = [],
        items: [WidgetDeckItem] = [],
        rotationIndex: Int = 0,
        rotationTotal: Int = 1
    ) {
        self.v = v
        self.isPaired = isPaired
        self.generatedAtMs = generatedAtMs
        self.suggestedRefreshSec = suggestedRefreshSec
        self.context = context
        self.timeBucket = timeBucket
        self.desktopActive = desktopActive
        self.counts = counts
        self.hero = hero
        self.quickJump = quickJump
        self.items = items
        self.rotationIndex = rotationIndex
        self.rotationTotal = rotationTotal
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.v = try c.decodeIfPresent(Int.self, forKey: .v) ?? 1
        self.isPaired = try c.decodeIfPresent(Bool.self, forKey: .isPaired) ?? true
        self.generatedAtMs = try c.decodeIfPresent(Double.self, forKey: .generatedAtMs) ?? (Date().timeIntervalSince1970 * 1000)
        self.suggestedRefreshSec = try c.decodeIfPresent(Int.self, forKey: .suggestedRefreshSec) ?? 1200
        self.context = try c.decodeIfPresent(String.self, forKey: .context) ?? "default"
        self.timeBucket = try c.decodeIfPresent(String.self, forKey: .timeBucket) ?? "workday"
        self.desktopActive = try c.decodeIfPresent(Bool.self, forKey: .desktopActive) ?? false
        self.counts = try c.decodeIfPresent(WidgetDeckCounts.self, forKey: .counts) ?? WidgetDeckCounts()
        self.hero = try c.decodeIfPresent(WidgetDeckItem.self, forKey: .hero)
        self.quickJump = try c.decodeIfPresent([WidgetDeckItem].self, forKey: .quickJump) ?? []
        self.items = try c.decodeIfPresent([WidgetDeckItem].self, forKey: .items) ?? []
        self.rotationIndex = try c.decodeIfPresent(Int.self, forKey: .rotationIndex) ?? 0
        self.rotationTotal = try c.decodeIfPresent(Int.self, forKey: .rotationTotal) ?? 1
    }

    /// Rotates the hero slot while keeping `quickJump` and `items` in stable canonical order.
    /// - P0 `attention` heroes never rotate away.
    /// - Auto-rotation (`manual == false`) pins a single running Bot, or rotates strictly among 2+ running Bots.
    /// - Manual tap cycling (`manual == true`) cycles across up to the top 3 Bots.
    public func withRotation(offset: Int, manual: Bool = false) -> WidgetDeckSnapshot {
        guard items.count >= 2, items[0].tier != .attention else {
            var copy = self
            copy.hero = items.first
            copy.quickJump = Array(items.dropFirst().prefix(3))
            copy.rotationIndex = 0
            copy.rotationTotal = 1
            return copy
        }
        let carouselSize = min(3, items.count)
        let poolCount: Int
        if manual {
            poolCount = carouselSize
        } else {
            let runningInTop = items.prefix(carouselSize).filter { $0.tier == .running }.count
            if runningInTop == 1 {
                poolCount = 1
            } else if runningInTop >= 2 {
                poolCount = runningInTop
            } else {
                poolCount = carouselSize
            }
        }
        let effective = poolCount <= 1 ? 0 : ((offset % poolCount) + poolCount) % poolCount
        let selectedHero = items[effective]
        let stableQuickJump = Array(items.filter { $0.agentId != selectedHero.agentId }.prefix(3))
        var copy = self
        copy.hero = selectedHero
        copy.quickJump = stableQuickJump
        copy.rotationIndex = effective
        copy.rotationTotal = max(1, carouselSize)
        return copy
    }

    public static func unpaired(now: Date = Date()) -> WidgetDeckSnapshot {
        WidgetDeckSnapshot(
            isPaired: false,
            generatedAtMs: now.timeIntervalSince1970 * 1000,
            suggestedRefreshSec: 1800
        )
    }

    /// Parses JSON returned by `GET /local/widget/deck`.
    public init?(json: JSONValue) {
        guard json["ok"]?.bool == true || json["items"]?.array != nil else { return nil }
        let itemsArr = (json["items"]?.array ?? []).compactMap(Self.parseItem)
        let heroItem = json["hero"].flatMap(Self.parseItem) ?? itemsArr.first
        let quickJumpArr: [WidgetDeckItem]
        if let qj = json["quickJump"]?.array {
            quickJumpArr = qj.compactMap(Self.parseItem)
        } else {
            quickJumpArr = Array(itemsArr.dropFirst().prefix(3))
        }
        let countsObj = json["counts"]
        let counts = WidgetDeckCounts(
            total: countsObj?["total"]?.int ?? itemsArr.count,
            attention: countsObj?["attention"]?.int ?? 0,
            running: countsObj?["running"]?.int ?? 0,
            unread: countsObj?["unread"]?.int ?? 0
        )
        self.init(
            v: json["v"]?.int ?? 1,
            isPaired: true,
            generatedAtMs: json["generatedAtMs"]?.double ?? (Date().timeIntervalSince1970 * 1000),
            suggestedRefreshSec: max(60, json["suggestedRefreshSec"]?.int ?? 1200),
            context: json["context"]?.text ?? "default",
            timeBucket: json["timeBucket"]?.text ?? "workday",
            desktopActive: json["desktopActive"]?.bool ?? false,
            counts: counts,
            hero: heroItem,
            quickJump: quickJumpArr,
            items: itemsArr
        )
    }

    private static func parseItem(_ raw: JSONValue) -> WidgetDeckItem? {
        guard let agentId = raw["agentId"]?.text, !agentId.isEmpty else { return nil }
        let name = raw["name"]?.text ?? agentId
        let tier = WidgetDeckTier(rawValue: raw["tier"]?.text ?? "") ?? .frequent
        let statusKind = WidgetDeckStatusKind(rawValue: raw["statusKind"]?.text ?? "") ?? .idle
        let progObj = raw["progress"]
        let progress: WidgetDeckProgress?
        if let progObj, !progObj.isNull, progObj.object != nil {
            progress = WidgetDeckProgress(
                done: progObj["done"]?.int ?? 0,
                total: progObj["total"]?.int ?? 0,
                open: progObj["open"]?.int,
                currentStep: progObj["currentStep"]?.text,
                kind: progObj["kind"]?.text,
                lane: progObj["lane"]?.text,
                runningWorkers: progObj["runningWorkers"]?.int,
                runningJobs: progObj["runningJobs"]?.int,
                workerModel: progObj["workerModel"]?.text,
                startedAtMs: progObj["startedAtMs"]?.double,
                planStatus: progObj["planStatus"]?.text,
                goalRound: progObj["goalRound"]?.int,
                goalMaxRounds: progObj["goalMaxRounds"]?.int
            )
        } else {
            progress = nil
        }
        let encoded = agentId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? agentId
        let voiceEnabled = raw["voiceEnabled"]?.bool ?? !(raw["isGroup"]?.bool ?? false)
        return WidgetDeckItem(
            agentId: agentId,
            name: name,
            title: raw["title"]?.text ?? "",
            isGroup: raw["isGroup"]?.bool ?? false,
            avatarShape: raw["avatarShape"]?.text ?? "blob",
            avatarColor: raw["avatarColor"]?.text ?? "blue",
            avatarUrl: raw["avatarUrl"]?.text,
            tier: tier,
            statusKind: statusKind,
            reasonCode: raw["reasonCode"]?.text ?? "recent",
            reasonLabelZh: raw["reasonLabelZh"]?.text ?? "常用",
            reasonLabelEn: raw["reasonLabelEn"]?.text ?? "Recent",
            preview: raw["preview"]?.text ?? "",
            score: raw["score"]?.double ?? 0,
            relevanceScore: raw["relevanceScore"]?.double ?? 25,
            progress: progress,
            unreadCount: raw["unreadCount"]?.int ?? 0,
            lastActivityAtMs: raw["lastActivityAtMs"]?.double ?? 0,
            voiceEnabled: voiceEnabled,
            deepLink: raw["deepLink"]?.text ?? "rokbot-local://agent/\(encoded)?from=widget",
            voiceDeepLink: raw["voiceDeepLink"]?.text ?? (voiceEnabled ? "rokbot-local://agent/\(encoded)?voice=1&from=widget" : nil)
        )
    }
}

// MARK: - Local Offline / Legacy-Host Smart Deck Fallback Builder

public enum WidgetDeckLocalBuilder {
    public static func stripMarkdown(_ raw: String?) -> String {
        guard let raw, !raw.isEmpty else { return "" }
        var s = raw
        // Strip fenced code blocks and inline formatting safely without regex runtime traps.
        let patterns: [(String, String)] = [
            ("```[\\s\\S]*?```", " "),
            ("`([^`]+)`", "$1"),
            ("!\\[[^\\]]*\\]\\([^)]*\\)", ""),
            ("\\[([^\\]]+)\\]\\([^)]*\\)", "$1"),
            ("(?m)^\\s{0,3}#{1,6}\\s+", ""),
            ("(?m)^\\s*[-*+]\\s+", ""),
            ("(?m)^\\s*>\\s+", ""),
            ("[*_~]{1,3}([^*_~]+)[*_~]{1,3}", "$1"),
            ("\\s+", " "),
        ]
        for (pattern, template) in patterns {
            if let regex = try? NSRegularExpression(pattern: pattern) {
                let range = NSRange(s.startIndex..<s.endIndex, in: s)
                s = regex.stringByReplacingMatches(in: s, range: range, withTemplate: template)
            }
        }
        s = s.trimmingCharacters(in: .whitespacesAndNewlines)
        if s.count > 140 {
            s = String(s.prefix(139)).trimmingCharacters(in: .whitespaces) + "…"
        }
        return s
    }

    public static func build(
        agents: [AgentSummary],
        pinnedIds: [String],
        isPaired: Bool,
        now: Date = Date(),
        limit: Int = 6,
        context: String = "default",
        userTaskHints: [String: String] = [:]
    ) -> WidgetDeckSnapshot {
        guard isPaired else { return .unpaired(now: now) }
        let visible = agents.filter { !$0.isHiddenFromSidebar }
        let nowMs = now.timeIntervalSince1970 * 1000
        let hour = Calendar.current.component(.hour, from: now)
        let bucket = (6..<11).contains(hour) ? "morning"
            : (11..<19).contains(hour) ? "workday"
            : (19..<23).contains(hour) ? "evening" : "night"

        guard !visible.isEmpty else {
            return WidgetDeckSnapshot(
                isPaired: true,
                generatedAtMs: nowMs,
                suggestedRefreshSec: 1800,
                context: context,
                timeBucket: bucket
            )
        }

        let pinOrder = Dictionary(pinnedIds.enumerated().map { ($1, $0) }, uniquingKeysWith: { a, _ in a })
        var attentionCount = 0
        var runningCount = 0
        var unreadCountTotal = 0

        let scored: [WidgetDeckItem] = visible.map { agent in
            let group = HomeArrangement.groupFor(agent)
            switch group {
            case .pending: attentionCount += 1
            case .running: runningCount += 1
            case .unread: unreadCountTotal += 1
            case .read: break
            }

            let lastActivity = max(agent.lastMessageAt ?? 0, agent.lastActivityAt, agent.updatedAtMs)
            let ageHours = max(0, (nowMs - lastActivity) / (3600 * 1000))
            let recencyBonus = lastActivity > 0 ? max(0, 40 - min(40, ageHours * 0.6)) : 0
            let pinBonus: Double = pinOrder[agent.id].map { max(10, 35 - Double($0) * 4) } ?? 0

            let prog: WidgetDeckProgress? = agent.activeProgress.map { ap in
                let effectiveOpen = TaskDescriptionFormatter.effectiveOpenCount(for: ap)
                let hasRatio = TaskDescriptionFormatter.hasGenuineOpenTaskRatio(done: ap.done, total: ap.total, open: effectiveOpen)
                let (hl, dt) = TaskDescriptionFormatter.formatProgressHeadlineAndDetail(
                    progress: ap,
                    fallbackUserTask: userTaskHints[agent.id],
                    isRunning: agent.isRunning || agent.isComposingMessage,
                    isChinese: true
                )
                let composedStep: String
                if let dt, hl.count <= 36, dt.count <= 36, !dt.hasPrefix("已完成"), !dt.hasPrefix("后台持续") {
                    composedStep = "\(hl) · \(dt)"
                } else {
                    composedStep = hl
                }
                return WidgetDeckProgress(
                    done: hasRatio ? max(0, ap.done) : 0,
                    total: hasRatio ? max(0, ap.total) : 0,
                    open: effectiveOpen,
                    currentStep: composedStep,
                    kind: ap.kind,
                    lane: ap.lane,
                    runningWorkers: ap.runningWorkers > 0 ? ap.runningWorkers : nil,
                    runningJobs: ap.runningJobs > 0 ? ap.runningJobs : nil,
                    workerModel: ap.workerModel,
                    startedAtMs: ap.liveStepStartedAtMs,
                    planStatus: ap.planStatus,
                    goalRound: ap.goalRound,
                    goalMaxRounds: ap.goalMaxRounds
                )
            }

            let tier: WidgetDeckTier
            let statusKind: WidgetDeckStatusKind
            let reasonCode: String
            let labelZh: String
            let labelEn: String
            let score: Double
            let relevance: Double

            switch group {
            case .pending:
                tier = .attention
                statusKind = .pending
                if agent.pendingAction?.kind == .approval {
                    reasonCode = "pending_approval"
                    labelZh = "待确认"
                    labelEn = "Needs approval"
                } else if agent.awaitingUserResponse {
                    reasonCode = "box_handoff"
                    labelZh = "待接管"
                    labelEn = "Needs takeover"
                } else {
                    reasonCode = "pending_question"
                    labelZh = "等你回复"
                    labelEn = "Waiting for you"
                }
                score = 1000 + recencyBonus + pinBonus
                relevance = 100
            case .running:
                tier = .running
                statusKind = .running
                reasonCode = "running"
                let bgTotal = (prog?.runningWorkers ?? 0) + (prog?.runningJobs ?? 0)
                if bgTotal > 0 && !(agent.isRunning || agent.isComposingMessage) {
                    labelZh = "后台 \(bgTotal) · 主聊可用"
                    labelEn = "\(bgTotal) bg · Chat ready"
                } else if let p = prog, TaskDescriptionFormatter.hasGenuineOpenTaskRatio(done: p.done, total: p.total, open: p.open) {
                    labelZh = "进行中 \(p.done)/\(p.total)"
                    labelEn = "Running \(p.done)/\(p.total)"
                } else if let maxR = prog?.goalMaxRounds, maxR > 0 {
                    labelZh = "推进目标"
                    labelEn = "Working on goal"
                } else {
                    labelZh = "处理中"
                    labelEn = "Working"
                }
                score = 750 + recencyBonus + pinBonus
                relevance = 85
            case .unread:
                tier = .unread
                statusKind = .unread
                reasonCode = "unread"
                let c = max(1, agent.unreadCount)
                labelZh = c > 1 ? "\(c) 条未读" : "未读"
                labelEn = c > 1 ? "\(c) unread" : "Unread"
                score = 550 + min(40, Double(c) * 8) + recencyBonus + pinBonus
                relevance = 72
            case .read:
                tier = .frequent
                statusKind = .idle
                let isPinned = pinOrder[agent.id] != nil
                reasonCode = isPinned ? "pinned" : "recent"
                labelZh = isPinned ? "置顶" : "常用"
                labelEn = isPinned ? "Pinned" : "Recent"
                score = 80 + recencyBonus + pinBonus
                relevance = 25
            }

            let cleanedPreview: String = {
                if group == .running {
                    let (hl, dt) = TaskDescriptionFormatter.formatProgressHeadlineAndDetail(
                        progress: agent.activeProgress,
                        fallbackUserTask: userTaskHints[agent.id],
                        isRunning: agent.isRunning || agent.isComposingMessage,
                        isChinese: true
                    )
                    if let dt, hl.count <= 36, dt.count <= 36, !dt.hasPrefix("已完成"), !dt.hasPrefix("后台持续") {
                        return "\(hl) · \(dt)"
                    }
                    return hl
                }
                let stripped = stripMarkdown(agent.lastMessagePreview)
                if !stripped.isEmpty { return stripped }
                if !agent.title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    return agent.title.trimmingCharacters(in: .whitespacesAndNewlines)
                }
                switch group {
                case .pending: return L10n.t("等待你的确认", "Waiting for your confirmation")
                case .running: return L10n.t("正在处理你的请求", "Working on your request")
                default: return L10n.t("点按开始对话", "Tap to start chatting")
                }
            }()

            let encoded = agent.id.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? agent.id
            let voiceEnabled = !agent.isGroup

            return WidgetDeckItem(
                agentId: agent.id,
                name: agent.name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? agent.id : agent.name,
                title: agent.title,
                isGroup: agent.isGroup,
                avatarShape: RokBotAvatarShapeCatalog.normalizeShapeKey(agent.avatarShape),
                avatarColor: AvatarHelpers.canonicalColorId(agent.avatarColor) ?? "blue",
                avatarUrl: agent.avatarUrl,
                tier: tier,
                statusKind: statusKind,
                reasonCode: reasonCode,
                reasonLabelZh: labelZh,
                reasonLabelEn: labelEn,
                preview: cleanedPreview,
                score: score,
                relevanceScore: relevance,
                progress: prog,
                unreadCount: max(0, agent.unreadCount),
                lastActivityAtMs: lastActivity,
                voiceEnabled: voiceEnabled,
                deepLink: "rokbot-local://agent/\(encoded)?from=widget&reason=\(reasonCode)",
                voiceDeepLink: voiceEnabled ? "rokbot-local://agent/\(encoded)?voice=1&from=widget&reason=\(reasonCode)" : nil
            )
        }
        .sorted { a, b in
            if a.score != b.score { return a.score > b.score }
            if a.lastActivityAtMs != b.lastActivityAtMs { return a.lastActivityAtMs > b.lastActivityAtMs }
            return a.agentId < b.agentId
        }

        let capped = Array(scored.prefix(max(1, min(12, limit))))
        let refreshSec = (attentionCount > 0 || runningCount > 0) ? 180 : (unreadCountTotal > 0 ? 300 : 1200)

        return WidgetDeckSnapshot(
            v: 1,
            isPaired: true,
            generatedAtMs: nowMs,
            suggestedRefreshSec: refreshSec,
            context: context,
            timeBucket: bucket,
            desktopActive: false,
            counts: WidgetDeckCounts(
                total: visible.count,
                attention: attentionCount,
                running: runningCount,
                unread: unreadCountTotal
            ),
            hero: capped.first,
            quickJump: Array(capped.dropFirst().prefix(3)),
            items: capped
        )
    }
}

// MARK: - App Group Shared Snapshot Store (Main App <-> WidgetKit Extension)

public enum WidgetDeckSharedStore {
    public static let appGroupId = "group.dev.rokbot.app"
    public static let widgetKind = "RokBotSmartWidget"
    private static let snapshotKey = "rokbot.widget.deck.snapshot.v1"
    private static let styleConfigKey = "rokbot.widget.style.config.v1"
    private static let rotationStepKey = "rokbot.widget.rotation.step.v1"
    private static let rotationHeroKey = "rokbot.widget.rotation.hero.v1"
    private static let rotationCtxKey = "rokbot.widget.rotation.ctx.v1"

    private static func resolveDefaults(suiteName: String? = appGroupId) -> UserDefaults {
        if let suiteName, let shared = UserDefaults(suiteName: suiteName) {
            return shared
        }
        return .standard
    }

    public static func currentManualRotationOffset(for snapshot: WidgetDeckSnapshot, suiteName: String? = appGroupId) -> Int? {
        guard snapshot.isPaired, snapshot.items.count >= 2, snapshot.items[0].tier != .attention else {
            return nil
        }
        let defaults = resolveDefaults(suiteName: suiteName)
        guard defaults.object(forKey: rotationStepKey) != nil else { return nil }
        let savedHero = defaults.string(forKey: rotationHeroKey) ?? ""
        let savedCtx = defaults.string(forKey: rotationCtxKey) ?? ""
        guard savedHero == snapshot.items[0].agentId, savedCtx == snapshot.context else {
            return nil
        }
        let step = max(0, defaults.integer(forKey: rotationStepKey))
        return step % min(3, snapshot.items.count)
    }

    @discardableResult
    public static func advanceManualRotation(suiteName: String? = appGroupId) -> WidgetDeckSnapshot? {
        guard let snap = load(suiteName: suiteName), snap.isPaired, snap.items.count >= 2 else {
            return nil
        }
        let canonical = snap.items[0]
        guard canonical.tier != .attention else { return nil }
        let defaults = resolveDefaults(suiteName: suiteName)
        let sameHeroAndCtx = (defaults.string(forKey: rotationHeroKey) == canonical.agentId)
            && (defaults.string(forKey: rotationCtxKey) == snap.context)
        let prevStep = sameHeroAndCtx ? max(0, defaults.integer(forKey: rotationStepKey)) : 0
        let carouselSize = min(3, snap.items.count)
        let nextStep = (prevStep + 1) % carouselSize
        let rotated = snap.withRotation(offset: nextStep, manual: true)

        defaults.set(rotated.rotationIndex, forKey: rotationStepKey)
        defaults.set(canonical.agentId, forKey: rotationHeroKey)
        defaults.set(snap.context, forKey: rotationCtxKey)
        if let data = try? JSONEncoder().encode(rotated) {
            defaults.set(data, forKey: snapshotKey)
        }
        return rotated
    }

    public static func save(_ snapshot: WidgetDeckSnapshot, suiteName: String? = appGroupId) {
        let defaults = resolveDefaults(suiteName: suiteName)
        let toSave: WidgetDeckSnapshot
        if let offset = currentManualRotationOffset(for: snapshot, suiteName: suiteName) {
            toSave = snapshot.withRotation(offset: offset, manual: true)
        } else {
            defaults.removeObject(forKey: rotationStepKey)
            if let canonical = snapshot.items.first, snapshot.isPaired {
                defaults.set(canonical.agentId, forKey: rotationHeroKey)
                defaults.set(snapshot.context, forKey: rotationCtxKey)
            } else {
                defaults.removeObject(forKey: rotationHeroKey)
                defaults.removeObject(forKey: rotationCtxKey)
            }
            toSave = snapshot
        }
        guard let data = try? JSONEncoder().encode(toSave) else { return }
        defaults.set(data, forKey: snapshotKey)
    }

    public static func load(suiteName: String? = appGroupId) -> WidgetDeckSnapshot? {
        let defaults = resolveDefaults(suiteName: suiteName)
        guard let data = defaults.data(forKey: snapshotKey) else { return nil }
        return try? JSONDecoder().decode(WidgetDeckSnapshot.self, from: data)
    }

    public static func saveStyle(_ config: WidgetStyleConfig, suiteName: String? = appGroupId) {
        let encoder = JSONEncoder()
        guard let data = try? encoder.encode(config) else { return }
        let defaults = resolveDefaults(suiteName: suiteName)
        defaults.set(data, forKey: styleConfigKey)
    }

    public static func loadStyle(suiteName: String? = appGroupId) -> WidgetStyleConfig {
        let defaults = resolveDefaults(suiteName: suiteName)
        guard let data = defaults.data(forKey: styleConfigKey),
              let decoded = try? JSONDecoder().decode(WidgetStyleConfig.self, from: data) else {
            return .default
        }
        return decoded
    }

    public static func clear(suiteName: String? = appGroupId) {
        let defaults = resolveDefaults(suiteName: suiteName)
        defaults.removeObject(forKey: snapshotKey)
        defaults.removeObject(forKey: rotationStepKey)
        defaults.removeObject(forKey: rotationHeroKey)
        defaults.removeObject(forKey: rotationCtxKey)
    }
}
