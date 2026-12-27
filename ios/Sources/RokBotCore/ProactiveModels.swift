import Foundation

// MARK: - Persona-Adaptive Proactive Interaction Models (Android TaskProgressModel parity)

public struct ProactiveDefaults: Sendable, Equatable {
    public var enabled: Bool
    public var mode: String // "full" | "task_only" | "off"
    public var personaAdapt: Bool
    public var proactiveCallEnabled: Bool
    public var quietEnabled: Bool
    public var quietStart: String
    public var quietEnd: String
    public var maxDailyPerBot: Int
    public var minIntervalMinutes: Int
    public var checkInIntervalMinutes: Int
    public var milestoneReportMinutes: Int
    public var backoffAfterUnanswered: Int

    public init(
        enabled: Bool = true,
        mode: String = "full",
        personaAdapt: Bool = true,
        proactiveCallEnabled: Bool = false,
        quietEnabled: Bool = true,
        quietStart: String = "22:30",
        quietEnd: String = "08:00",
        maxDailyPerBot: Int = 3,
        minIntervalMinutes: Int = 60,
        checkInIntervalMinutes: Int = 120,
        milestoneReportMinutes: Int = 5,
        backoffAfterUnanswered: Int = 2
    ) {
        self.enabled = enabled
        self.mode = mode
        self.personaAdapt = personaAdapt
        self.proactiveCallEnabled = proactiveCallEnabled
        self.quietEnabled = quietEnabled
        self.quietStart = quietStart
        self.quietEnd = quietEnd
        self.maxDailyPerBot = maxDailyPerBot
        self.minIntervalMinutes = minIntervalMinutes
        self.checkInIntervalMinutes = checkInIntervalMinutes
        self.milestoneReportMinutes = milestoneReportMinutes
        self.backoffAfterUnanswered = backoffAfterUnanswered
    }
}

public struct ProactivePersonaProfile: Sendable, Equatable {
    public var archetype: String
    public var labelZh: String
    public var labelEn: String
    public var toneZh: String
    public var toneEn: String

    public init(
        archetype: String = "executive",
        labelZh: String = "执行助理",
        labelEn: String = "Executive Assistant",
        toneZh: String = "",
        toneEn: String = ""
    ) {
        self.archetype = archetype
        self.labelZh = labelZh
        self.labelEn = labelEn
        self.toneZh = toneZh
        self.toneEn = toneEn
    }
}

public struct BotProactiveConfig: Sendable, Equatable, Identifiable {
    public var id: String { agentId }
    public var agentId: String
    public var name: String
    public var mode: String // "inherit" | "full" | "task_only" | "off"
    public var styleOverride: String // "auto" | "executive" | "companion" | "coach" | "researcher" | "concise"
    public var proactiveCallMode: String // "inherit" | "on" | "off"
    public var effectiveProactiveCallEnabled: Bool
    public var customHint: String
    public var quietMode: String // "inherit" | "custom" | "off"
    public var quietStart: String
    public var quietEnd: String
    public var persona: ProactivePersonaProfile
    public var dailySentCount: Int
    public var maxDaily: Int
    public var unansweredCount: Int
    public var inQuietHours: Bool
    public var backedOff: Bool

    public init(
        agentId: String,
        name: String,
        mode: String = "inherit",
        styleOverride: String = "auto",
        proactiveCallMode: String = "inherit",
        effectiveProactiveCallEnabled: Bool = false,
        customHint: String = "",
        quietMode: String = "inherit",
        quietStart: String = "22:30",
        quietEnd: String = "08:00",
        persona: ProactivePersonaProfile = ProactivePersonaProfile(),
        dailySentCount: Int = 0,
        maxDaily: Int = 3,
        unansweredCount: Int = 0,
        inQuietHours: Bool = false,
        backedOff: Bool = false
    ) {
        self.agentId = agentId
        self.name = name
        self.mode = mode
        self.styleOverride = styleOverride
        self.proactiveCallMode = proactiveCallMode
        self.effectiveProactiveCallEnabled = effectiveProactiveCallEnabled
        self.customHint = customHint
        self.quietMode = quietMode
        self.quietStart = quietStart
        self.quietEnd = quietEnd
        self.persona = persona
        self.dailySentCount = dailySentCount
        self.maxDaily = maxDaily
        self.unansweredCount = unansweredCount
        self.inQuietHours = inQuietHours
        self.backedOff = backedOff
    }
}

public struct ProactiveSettingsBundle: Sendable, Equatable {
    public var rawSettings: JSONValue
    public var defaults: ProactiveDefaults
    public var bots: [BotProactiveConfig]

    public init(
        rawSettings: JSONValue = .object([:]),
        defaults: ProactiveDefaults = ProactiveDefaults(),
        bots: [BotProactiveConfig] = []
    ) {
        self.rawSettings = rawSettings
        self.defaults = defaults
        self.bots = bots
    }
}

public struct ProactiveLogItem: Sendable, Equatable, Identifiable {
    public var id: String
    public var agentId: String
    public var botName: String
    public var archetype: String
    public var decision: String
    public var preview: String
    public var createdAtMs: Int64

    public init(
        id: String,
        agentId: String,
        botName: String,
        archetype: String,
        decision: String,
        preview: String,
        createdAtMs: Int64 = 0
    ) {
        self.id = id
        self.agentId = agentId
        self.botName = botName
        self.archetype = archetype
        self.decision = decision
        self.preview = preview
        self.createdAtMs = createdAtMs
    }
}

public struct ProactiveTriggerResult: Sendable, Equatable {
    public var decision: String
    public var preview: String

    public init(decision: String = "silent", preview: String = "") {
        self.decision = decision
        self.preview = preview
    }
}

public enum ProactiveModelsParser {
    public static let perBotModeKeys: [String] = ["inherit", "full", "task_only", "off"]
    public static let globalModeKeys: [String] = ["full", "task_only", "off"]
    public static let styleKeys: [String] = ["auto", "executive", "companion", "coach", "researcher", "concise"]
    public static let callModeKeys: [String] = ["inherit", "on", "off"]
    public static let quietModeKeys: [String] = ["inherit", "custom", "off"]

    public static func parseSettings(_ root: JSONValue) -> ProactiveSettingsBundle {
        let settings = root["settings"]?.object != nil ? (root["settings"] ?? .object([:])) : root
        let dObj = settings["defaults"]?.object ?? settings.object ?? [:]
        let qObj = dObj["quietHours"]?.object ?? [:]

        // Host DEFAULT_PROACTIVE_DEFAULTS.enabled is true; never default to false!
        let enabled = dObj["enabled"]?.bool ?? true
        let mode = nonEmpty(dObj["mode"]?.text) ?? "full"
        let personaAdapt = dObj["personaAdapt"]?.bool ?? true
        let proactiveCallEnabled = dObj["proactiveCallEnabled"]?.bool ?? false
        let quietEnabled = qObj["enabled"]?.bool ?? true
        let quietStart = nonEmpty(qObj["start"]?.text) ?? "22:30"
        let quietEnd = nonEmpty(qObj["end"]?.text) ?? "08:00"
        let maxDailyPerBot = max(1, min(50, dObj["maxDailyPerBot"]?.int ?? 3))
        let minIntervalMinutes = dObj["minIntervalMinutes"]?.int ?? 60
        let checkInIntervalMinutes = dObj["checkInIntervalMinutes"]?.int ?? 120
        let milestoneReportMinutes = dObj["milestoneReportMinutes"]?.int ?? 5
        let backoffAfterUnanswered = dObj["backoffAfterUnanswered"]?.int ?? 2

        let defaults = ProactiveDefaults(
            enabled: enabled,
            mode: mode,
            personaAdapt: personaAdapt,
            proactiveCallEnabled: proactiveCallEnabled,
            quietEnabled: quietEnabled,
            quietStart: quietStart,
            quietEnd: quietEnd,
            maxDailyPerBot: maxDailyPerBot,
            minIntervalMinutes: minIntervalMinutes,
            checkInIntervalMinutes: checkInIntervalMinutes,
            milestoneReportMinutes: milestoneReportMinutes,
            backoffAfterUnanswered: backoffAfterUnanswered
        )

        let botsCfg = settings["bots"]?.object ?? [:]
        var bots: [BotProactiveConfig] = []
        if let arr = root["bots"]?.array {
            for item in arr {
                guard let b = item.object, let agentId = nonEmpty(b["agentId"]?.text) else { continue }
                let cfg = botsCfg[agentId]?.object ?? [:]
                let pObj = b["persona"]?.object ?? [:]
                let effObj = b["effective"]?.object ?? [:]
                let stObj = b["state"]?.object ?? [:]

                let persona = ProactivePersonaProfile(
                    archetype: nonEmpty(pObj["archetype"]?.text) ?? "executive",
                    labelZh: nonEmpty(pObj["labelZh"]?.text) ?? "执行助理",
                    labelEn: nonEmpty(pObj["labelEn"]?.text) ?? "Executive Assistant",
                    toneZh: pObj["toneZh"]?.text ?? "",
                    toneEn: pObj["toneEn"]?.text ?? ""
                )

                let bqObj = cfg["quietHours"]?.object
                let quietMode: String
                if let explicit = nonEmpty(bqObj?["mode"]?.text),
                   quietModeKeys.contains(explicit) {
                    quietMode = explicit
                } else if let bqObj {
                    quietMode = (bqObj["enabled"]?.bool ?? true) ? "custom" : "off"
                } else {
                    quietMode = "inherit"
                }

                let bqStart = nonEmpty(bqObj?["start"]?.text) ?? defaults.quietStart
                let bqEnd = nonEmpty(bqObj?["end"]?.text) ?? defaults.quietEnd

                let rawCallMode = nonEmpty(cfg["proactiveCallMode"]?.text) ?? "inherit"
                let proactiveCallMode = callModeKeys.contains(rawCallMode) ? rawCallMode : "inherit"
                let effectiveProactiveCallEnabled = effObj["proactiveCallEnabled"]?.bool ?? (
                    proactiveCallMode == "on" ? true : (proactiveCallMode == "off" ? false : defaults.proactiveCallEnabled)
                )

                bots.append(BotProactiveConfig(
                    agentId: agentId,
                    name: nonEmpty(b["name"]?.text) ?? agentId,
                    mode: nonEmpty(cfg["mode"]?.text) ?? "inherit",
                    styleOverride: nonEmpty(cfg["styleOverride"]?.text) ?? "auto",
                    proactiveCallMode: proactiveCallMode,
                    effectiveProactiveCallEnabled: effectiveProactiveCallEnabled,
                    customHint: cfg["customHint"]?.text ?? "",
                    quietMode: quietMode,
                    quietStart: bqStart,
                    quietEnd: bqEnd,
                    persona: persona,
                    dailySentCount: stObj["dailySentCount"]?.int ?? 0,
                    maxDaily: effObj["maxDaily"]?.int ?? defaults.maxDailyPerBot,
                    unansweredCount: stObj["unansweredCount"]?.int ?? 0,
                    inQuietHours: stObj["inQuietHours"]?.bool ?? false,
                    backedOff: stObj["backedOff"]?.bool ?? false
                ))
            }
        }

        return ProactiveSettingsBundle(rawSettings: settings, defaults: defaults, bots: bots)
    }

    public static func parseHistory(_ root: JSONValue) -> [ProactiveLogItem] {
        guard let arr = root["items"]?.array else { return [] }
        return arr.enumerated().compactMap { idx, val -> ProactiveLogItem? in
            guard let item = val.object else { return nil }
            let agentId = item["agentId"]?.text ?? ""
            let ts = Int64(item["createdAtMs"]?.double ?? item["at"]?.double ?? item["ts"]?.double ?? 0)
            let id = nonEmpty(item["id"]?.text) ?? "\(agentId)-\(ts)-\(idx)"
            return ProactiveLogItem(
                id: id,
                agentId: agentId,
                botName: item["botName"]?.text ?? "",
                archetype: nonEmpty(item["archetype"]?.text) ?? "executive",
                decision: nonEmpty(item["decision"]?.text) ?? "silent",
                preview: item["preview"]?.text ?? "",
                createdAtMs: ts
            )
        }
    }

    public static func buildGlobalUpdatePayload(
        bundle: ProactiveSettingsBundle,
        enabled: Bool,
        personaAdapt: Bool,
        proactiveCallEnabled: Bool = false,
        mode: String,
        quietEnabled: Bool,
        quietStart: String,
        quietEnd: String,
        maxDailyPerBot: Int
    ) -> JSONValue {
        var root = bundle.rawSettings.object ?? [:]
        var defs = root["defaults"]?.object ?? [:]
        defs["enabled"] = .bool(enabled)
        defs["personaAdapt"] = .bool(personaAdapt)
        defs["proactiveCallEnabled"] = .bool(proactiveCallEnabled)
        defs["mode"] = .string(globalModeKeys.contains(mode) ? mode : "full")
        var qh = defs["quietHours"]?.object ?? [:]
        qh["enabled"] = .bool(quietEnabled)
        let cleanStart = quietStart.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanEnd = quietEnd.trimmingCharacters(in: .whitespacesAndNewlines)
        qh["start"] = .string(cleanStart.isEmpty ? "22:30" : cleanStart)
        qh["end"] = .string(cleanEnd.isEmpty ? "08:00" : cleanEnd)
        defs["quietHours"] = .object(qh)
        defs["maxDailyPerBot"] = .number(Double(max(1, min(50, maxDailyPerBot))))
        root["defaults"] = .object(defs)
        return .object(root)
    }

    public static func buildPerBotUpdatePayload(
        bundle: ProactiveSettingsBundle,
        agentId: String,
        mode: String,
        styleOverride: String,
        proactiveCallMode: String = "inherit",
        quietMode: String,
        quietStart: String,
        quietEnd: String,
        customHint: String
    ) -> JSONValue {
        var root = bundle.rawSettings.object ?? [:]
        var bots = root["bots"]?.object ?? [:]
        var entry = bots[agentId]?.object ?? [:]
        entry["mode"] = .string(perBotModeKeys.contains(mode) ? mode : "inherit")
        entry["styleOverride"] = .string(styleKeys.contains(styleOverride) ? styleOverride : "auto")
        entry["proactiveCallMode"] = .string(callModeKeys.contains(proactiveCallMode) ? proactiveCallMode : "inherit")
        entry["customHint"] = .string(customHint.trimmingCharacters(in: .whitespacesAndNewlines))
        let normalizedQMode = quietModeKeys.contains(quietMode) ? quietMode : "inherit"
        let cleanStart = quietStart.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanEnd = quietEnd.trimmingCharacters(in: .whitespacesAndNewlines)
        // Always include explicit mode so new Host never retains prior custom/off quiet hours when resetting to inherit.
        var qh: [String: JSONValue] = [
            "mode": .string(normalizedQMode),
            "enabled": .bool(normalizedQMode != "off"),
            "start": .string(cleanStart.isEmpty ? bundle.defaults.quietStart : cleanStart),
            "end": .string(cleanEnd.isEmpty ? bundle.defaults.quietEnd : cleanEnd)
        ]
        if normalizedQMode == "inherit" {
            qh["start"] = .string(bundle.defaults.quietStart)
            qh["end"] = .string(bundle.defaults.quietEnd)
        }
        entry["quietHours"] = .object(qh)
        bots[agentId] = .object(entry)
        root["bots"] = .object(bots)
        return .object(root)
    }

    public static func modeLabel(_ key: String, isZh: Bool) -> String {
        switch key {
        case "inherit": return isZh ? "跟随默认" : "Inherit default"
        case "full": return isZh ? "完整主动互动" : "Full proactive"
        case "task_only": return isZh ? "仅任务节点汇报" : "Task milestones only"
        case "off": return isZh ? "关闭" : "Off"
        default: return key
        }
    }

    public static func archetypeLabel(_ key: String, isZh: Bool) -> String {
        switch key {
        case "auto": return isZh ? "跟随人设自动适配" : "Auto-adapt to persona"
        case "executive": return isZh ? "执行助理" : "Executive Assistant"
        case "companion": return isZh ? "温暖伙伴" : "Warm Companion"
        case "coach": return isZh ? "督促教练" : "Coach"
        case "researcher": return isZh ? "情报研究" : "Researcher"
        case "concise": return isZh ? "极简克制" : "Concise"
        default: return key
        }
    }

    public static func proactiveCallModeLabel(_ key: String, globalEnabled: Bool, isZh: Bool) -> String {
        switch key {
        case "on": return isZh ? "允许来电" : "Allow calls"
        case "off": return isZh ? "关闭" : "Off"
        default:
            return isZh
                ? "跟随全局（\(globalEnabled ? "开启" : "关闭")）"
                : "Inherit global (\(globalEnabled ? "On" : "Off"))"
        }
    }

    public static func quietModeLabel(_ key: String, globalRange: String, isZh: Bool) -> String {
        switch key {
        case "inherit":
            if globalRange.isEmpty {
                return isZh ? "跟随全局（已关闭）" : "Inherit global (Off)"
            }
            return isZh ? "跟随全局 (\(globalRange))" : "Inherit global (\(globalRange))"
        case "custom":
            return isZh ? "自定义时段" : "Custom hours"
        case "off":
            return isZh ? "不免打扰（全天允许）" : "Off (allow 24/7)"
        default:
            return key
        }
    }

    public static func decisionLabel(_ key: String, isZh: Bool) -> String {
        switch key {
        case "sent": return isZh ? "已发送" : "Sent"
        case "silent": return isZh ? "保持静默" : "Stayed silent"
        case "quiet_hours": return isZh ? "免打扰跳过" : "Skipped (quiet hours)"
        case "rate_limited": return isZh ? "频率受限" : "Rate limited"
        case "daily_limit": return isZh ? "已达今日上限" : "Daily limit reached"
        case "backed_off": return isZh ? "未回复退避" : "Backed off"
        case "disabled": return isZh ? "已关闭" : "Disabled"
        case "error": return isZh ? "执行出错" : "Error"
        default: return key
        }
    }

    private static func nonEmpty(_ s: String?) -> String? {
        guard let trimmed = s?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        return trimmed
    }
}
