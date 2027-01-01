import Foundation

public enum VisualCronFrequency: String, CaseIterable, Sendable, Equatable, Hashable {
    case hourly
    case daily
    case weekdays
    case weekly
    case monthly
    case interval
    case custom
}

public enum VisualIntervalUnit: String, CaseIterable, Sendable, Equatable, Hashable {
    case minute
    case hour
}

public struct VisualCronState: Sendable, Equatable, Hashable {
    public var frequency: VisualCronFrequency
    public var hour: Int
    public var minute: Int
    public var weekdays: [Int]
    public var dayOfMonth: Int
    public var intervalUnit: VisualIntervalUnit
    public var intervalValue: Int
    public var customCron: String

    public init(
        frequency: VisualCronFrequency = .daily,
        hour: Int = 9,
        minute: Int = 0,
        weekdays: [Int] = [1],
        dayOfMonth: Int = 1,
        intervalUnit: VisualIntervalUnit = .minute,
        intervalValue: Int = 15,
        customCron: String = ""
    ) {
        self.frequency = frequency
        self.hour = hour
        self.minute = minute
        self.weekdays = weekdays
        self.dayOfMonth = dayOfMonth
        self.intervalUnit = intervalUnit
        self.intervalValue = intervalValue
        self.customCron = customCron
    }
}

public enum RoutineScheduleFormatter {
    private static let weekdayZh = ["日", "一", "二", "三", "四", "五", "六"]
    private static let weekdayEnShort = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"]
    private static let weekdayEnPlural = [
        "Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays",
    ]
    private static let weekdayDisplayOrder = [1, 2, 3, 4, 5, 6, 0]
    private static let monthEnShort = [
        "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
    ]

    private struct ParsedCron {
        let minuteRaw: String
        let hourRaw: String
        let domRaw: String
        let monthRaw: String
        let dowRaw: String
        let minutes: [Int]
        let hours: [Int]
        let dom: [Int]
        let months: [Int]
        let dow: [Int]
    }

    private static func pad2(_ value: Int) -> String {
        String(format: "%02d", max(0, value))
    }

    private static func parseField(
        _ field: String,
        lower: Int,
        upper: Int,
        normalizeSevenToZero: Bool = false
    ) -> Set<Int>? {
        var out = Set<Int>()
        for part in field.split(separator: ",", omittingEmptySubsequences: false) {
            let trimmed = part.trimmingCharacters(in: .whitespaces)
            if trimmed.isEmpty { return nil }
            let slash = trimmed.split(separator: "/", omittingEmptySubsequences: false)
            if slash.count > 2 { return nil }
            let rangePart = String(slash[0])
            let stepPart: String? = slash.count == 2 ? String(slash[1]) : nil
            if let stepPart, stepPart.trimmingCharacters(in: .whitespaces).isEmpty { return nil }
            let step: Int
            if let stepPart {
                guard let parsed = Int(stepPart.trimmingCharacters(in: .whitespaces)), parsed > 0 else { return nil }
                step = parsed
            } else {
                step = 1
            }

            var start = lower
            var end = upper
            if rangePart != "*" {
                if rangePart.contains("-") {
                    let bounds = rangePart.split(separator: "-", omittingEmptySubsequences: false)
                    if bounds.count != 2 { return nil }
                    guard let a = Int(bounds[0].trimmingCharacters(in: .whitespaces)),
                          let b = Int(bounds[1].trimmingCharacters(in: .whitespaces))
                    else { return nil }
                    if a < lower || b > upper || a > b { return nil }
                    start = a
                    end = b
                } else {
                    guard let n = Int(rangePart.trimmingCharacters(in: .whitespaces)) else { return nil }
                    if n < lower || n > upper { return nil }
                    start = n
                    end = stepPart != nil ? upper : n
                }
            }
            var v = start
            while v <= end {
                out.insert(normalizeSevenToZero && v == 7 ? 0 : v)
                v += step
            }
        }
        return out.isEmpty ? nil : out
    }

    public static func normalizeMacro(_ expr: String) -> String {
        let trimmed = expr.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return trimmed }
        if trimmed.hasPrefix("@") {
            let collapsed = trimmed.lowercased()
                .split(whereSeparator: { $0.isWhitespace })
                .joined(separator: " ")
            switch collapsed {
            case "@hourly": return "0 * * * *"
            case "@daily", "@midnight": return "0 0 * * *"
            case "@weekly": return "0 0 * * 0"
            case "@monthly": return "0 0 1 * *"
            case "@yearly", "@annually": return "0 0 1 1 *"
            default: break
            }
            let parts = collapsed.split(separator: " ").map(String.init)
            if parts.count >= 2 && parts[0] == "@every" {
                let token = parts.dropFirst().joined()
                if token.hasSuffix("m"), let n = Int(token.dropLast()), (1...59).contains(n) {
                    return "*/\(n) * * * *"
                }
                if token.hasSuffix("h"), let n = Int(token.dropLast()), (1...23).contains(n) {
                    return "0 */\(n) * * *"
                }
            }
            return trimmed
        }
        let fields = trimmed.split(whereSeparator: { $0.isWhitespace }).map(String.init)
        if fields.count != 5 { return trimmed }
        let dow = fields[4]
            .split(separator: ",", omittingEmptySubsequences: false)
            .map { token -> String in
                let t = token.trimmingCharacters(in: .whitespaces)
                return t == "7" ? "0" : t
            }
            .joined(separator: ",")
        return "\(fields[0]) \(fields[1]) \(fields[2]) \(fields[3]) \(dow)"
    }

    public static func isValidCron(_ expr: String) -> Bool {
        let fields = normalizeMacro(expr).split(whereSeparator: { $0.isWhitespace }).map(String.init)
        if fields.count != 5 { return false }
        return parseField(fields[0], lower: 0, upper: 59) != nil
            && parseField(fields[1], lower: 0, upper: 23) != nil
            && parseField(fields[2], lower: 1, upper: 31) != nil
            && parseField(fields[3], lower: 1, upper: 12) != nil
            && parseField(fields[4], lower: 0, upper: 7, normalizeSevenToZero: true) != nil
    }

    public static func parseCronToVisual(_ cron: String) -> VisualCronState {
        let raw = cron.trimmingCharacters(in: .whitespacesAndNewlines)
        let fallback = VisualCronState(frequency: .custom, customCron: raw)
        if raw.isEmpty { return fallback }
        guard let parsed = parseCron(raw) else { return fallback }
        let domMonthDowAllWildcard = isWildcard(parsed.domRaw)
            && isWildcard(parsed.monthRaw)
            && isWildcard(parsed.dowRaw)

        if isWildcard(parsed.minuteRaw) && isWildcard(parsed.hourRaw) && domMonthDowAllWildcard {
            return VisualCronState(
                frequency: .interval,
                hour: 0,
                minute: 0,
                intervalUnit: .minute,
                intervalValue: 1,
                customCron: raw
            )
        }

        if let minuteStep = starStep(parsed.minuteRaw), minuteStep > 0,
           isWildcard(parsed.hourRaw), domMonthDowAllWildcard {
            return VisualCronState(
                frequency: .interval,
                hour: 0,
                minute: 0,
                intervalUnit: .minute,
                intervalValue: min(59, max(1, minuteStep)),
                customCron: raw
            )
        }

        if isNumberList(parsed.minuteRaw), parsed.minutes.count == 1,
           isWildcard(parsed.hourRaw), domMonthDowAllWildcard {
            return VisualCronState(
                frequency: .hourly,
                hour: 9,
                minute: parsed.minutes[0],
                customCron: raw
            )
        }

        if let hourStep = starStep(parsed.hourRaw), hourStep > 0,
           isNumberList(parsed.minuteRaw), parsed.minutes.count == 1,
           domMonthDowAllWildcard {
            let minute = parsed.minutes[0]
            if hourStep == 1 {
                return VisualCronState(
                    frequency: .hourly,
                    hour: 9,
                    minute: minute,
                    customCron: raw
                )
            }
            return VisualCronState(
                frequency: .interval,
                hour: 9,
                minute: minute,
                intervalUnit: .hour,
                intervalValue: min(23, max(1, hourStep)),
                customCron: raw
            )
        }

        if isNumberList(parsed.minuteRaw), parsed.minutes.count == 1,
           isNumberList(parsed.hourRaw), parsed.hours.count == 1 {
            let minute = parsed.minutes[0]
            let hour = parsed.hours[0]
            if domMonthDowAllWildcard {
                return VisualCronState(
                    frequency: .daily,
                    hour: hour,
                    minute: minute,
                    customCron: raw
                )
            }
            if isWildcard(parsed.domRaw), isWildcard(parsed.monthRaw), !isWildcard(parsed.dowRaw) {
                if parsed.dow == [1, 2, 3, 4, 5] {
                    return VisualCronState(
                        frequency: .weekdays,
                        hour: hour,
                        minute: minute,
                        weekdays: [1, 2, 3, 4, 5],
                        customCron: raw
                    )
                }
                let days = Array(Set(parsed.dow.filter { $0 >= 0 && $0 <= 6 })).sorted()
                if !days.isEmpty {
                    return VisualCronState(
                        frequency: .weekly,
                        hour: hour,
                        minute: minute,
                        weekdays: days,
                        customCron: raw
                    )
                }
            }
            if !isWildcard(parsed.domRaw), parsed.dom.count == 1,
               isWildcard(parsed.monthRaw), isWildcard(parsed.dowRaw) {
                return VisualCronState(
                    frequency: .monthly,
                    hour: hour,
                    minute: minute,
                    dayOfMonth: parsed.dom[0],
                    customCron: raw
                )
            }
        }
        return fallback
    }

    public static func buildCronFromVisual(_ state: VisualCronState) -> String {
        let hour = min(23, max(0, state.hour))
        let minute = min(59, max(0, state.minute))
        switch state.frequency {
        case .hourly:
            return "\(minute) * * * *"
        case .daily:
            return "\(minute) \(hour) * * *"
        case .weekdays:
            return "\(minute) \(hour) * * 1-5"
        case .weekly:
            let days = Array(Set(state.weekdays.filter { $0 >= 0 && $0 <= 6 })).sorted()
            let dowField = days.isEmpty ? "1" : days.map(String.init).joined(separator: ",")
            return "\(minute) \(hour) * * \(dowField)"
        case .monthly:
            return "\(minute) \(hour) \(min(31, max(1, state.dayOfMonth))) * *"
        case .interval:
            if state.intervalUnit == .hour {
                let value = min(23, max(1, state.intervalValue))
                return value == 1 ? "\(minute) * * * *" : "\(minute) */\(value) * * *"
            }
            let value = min(59, max(1, state.intervalValue))
            return value == 1 ? "* * * * *" : "*/\(value) * * * *"
        case .custom:
            return state.customCron.trimmingCharacters(in: .whitespacesAndNewlines)
        }
    }

    private static func parseCron(_ expr: String) -> ParsedCron? {
        let fields = normalizeMacro(expr).split(whereSeparator: { $0.isWhitespace }).map(String.init)
        if fields.count != 5 { return nil }
        guard let minutes = parseField(fields[0], lower: 0, upper: 59),
              let hours = parseField(fields[1], lower: 0, upper: 23),
              let dom = parseField(fields[2], lower: 1, upper: 31),
              let months = parseField(fields[3], lower: 1, upper: 12),
              let dow = parseField(fields[4], lower: 0, upper: 7, normalizeSevenToZero: true)
        else { return nil }
        return ParsedCron(
            minuteRaw: fields[0],
            hourRaw: fields[1],
            domRaw: fields[2],
            monthRaw: fields[3],
            dowRaw: fields[4],
            minutes: minutes.sorted(),
            hours: hours.sorted(),
            dom: dom.sorted(),
            months: months.sorted(),
            dow: dow.sorted()
        )
    }

    private static func isWildcard(_ raw: String) -> Bool { raw == "*" }

    private static func starStep(_ raw: String) -> Int? {
        guard let range = raw.range(of: #"^\*/\s*(\d+)$"#, options: .regularExpression) else { return nil }
        let matched = String(raw[range])
        guard let slashIdx = matched.firstIndex(of: "/") else { return nil }
        return Int(matched[matched.index(after: slashIdx)...].trimmingCharacters(in: .whitespaces))
    }

    private static func isNumberList(_ raw: String) -> Bool {
        raw.range(of: #"^\d+(,\d+)*$"#, options: .regularExpression) != nil
    }

    private static func parseRange(_ raw: String) -> (Int, Int)? {
        let parts = raw.split(separator: "-", omittingEmptySubsequences: false)
        guard parts.count == 2, let a = Int(parts[0]), let b = Int(parts[1]), a <= b else { return nil }
        return (a, b)
    }

    private static func buildTimes(hours: [Int], minutes: [Int]) -> [String] {
        var out: [String] = []
        for h in hours {
            for m in minutes {
                out.append("\(pad2(h)):\(pad2(m))")
            }
        }
        return out
    }

    private static func weekdaysZhPrefix(_ dow: [Int]) -> String {
        let ordered = weekdayDisplayOrder.filter { dow.contains($0) }
        return "每周" + ordered.map { weekdayZh[$0] }.joined(separator: "、")
    }

    private static func weekdaysEnPrefix(_ dow: [Int]) -> String {
        if dow.count == 1 { return weekdayEnPlural[dow[0]] }
        let ordered = weekdayDisplayOrder.filter { dow.contains($0) }
        return ordered.map { weekdayEnShort[$0] }.joined(separator: ", ")
    }

    private static func describeDayPrefix(_ parsed: ParsedCron, isChinese: Bool) -> String? {
        if !isWildcard(parsed.monthRaw) { return nil }
        if isWildcard(parsed.domRaw) && isWildcard(parsed.dowRaw) {
            return isChinese ? "每天" : "Daily"
        }
        if isWildcard(parsed.domRaw) && !isWildcard(parsed.dowRaw) {
            if parsed.dow == [1, 2, 3, 4, 5] { return isChinese ? "工作日" : "Weekdays" }
            if parsed.dow == [0, 6] { return isChinese ? "周末" : "Weekends" }
            return isChinese ? weekdaysZhPrefix(parsed.dow) : weekdaysEnPrefix(parsed.dow)
        }
        if !isWildcard(parsed.domRaw) && isWildcard(parsed.dowRaw) {
            if parsed.dom.count == 1 {
                return isChinese ? "每月 \(parsed.dom[0]) 日" : "Day \(parsed.dom[0]) monthly"
            }
            let joined = parsed.dom.map(String.init).joined(separator: isChinese ? "、" : ", ")
            return isChinese ? "每月 \(joined) 日" : "Days \(joined) monthly"
        }
        return nil
    }

    public static func describeCron(_ cron: String, isChinese: Bool) -> String {
        let raw = cron.trimmingCharacters(in: .whitespacesAndNewlines)
        if raw.isEmpty { return raw }
        guard let parsed = parseCron(raw) else { return raw }

        let allWildcard = isWildcard(parsed.minuteRaw) && isWildcard(parsed.hourRaw)
            && isWildcard(parsed.domRaw) && isWildcard(parsed.monthRaw) && isWildcard(parsed.dowRaw)
        if allWildcard { return isChinese ? "每分钟" : "Every minute" }

        let domMonthDowAllWildcard = isWildcard(parsed.domRaw) && isWildcard(parsed.monthRaw) && isWildcard(parsed.dowRaw)

        let minuteStep = starStep(parsed.minuteRaw)
        if let minuteStep, minuteStep > 0, isWildcard(parsed.hourRaw), domMonthDowAllWildcard {
            if minuteStep == 1 { return isChinese ? "每分钟" : "Every minute" }
            return isChinese ? "每 \(minuteStep) 分钟" : "Every \(minuteStep) minutes"
        }

        let hourStep = starStep(parsed.hourRaw)
        if let hourStep, hourStep > 0, domMonthDowAllWildcard, isNumberList(parsed.minuteRaw),
           parsed.minutes.count == 1 {
            let minuteSingle = parsed.minutes[0]
            if hourStep == 1 {
                if minuteSingle == 0 { return isChinese ? "每小时" : "Every hour" }
                return isChinese
                    ? "每小时第 \(pad2(minuteSingle)) 分"
                    : "Hourly at :\(pad2(minuteSingle))"
            }
            if minuteSingle == 0 { return isChinese ? "每 \(hourStep) 小时" : "Every \(hourStep) hours" }
            return isChinese
                ? "每 \(hourStep) 小时（:\(pad2(minuteSingle))）"
                : "Every \(hourStep) hours at :\(pad2(minuteSingle))"
        }

        if isWildcard(parsed.hourRaw), domMonthDowAllWildcard, isNumberList(parsed.minuteRaw) {
            let times = parsed.minutes.map { pad2($0) }
            if parsed.minutes.count == 1 && parsed.minutes[0] == 0 {
                return isChinese ? "每小时" : "Every hour"
            }
            let joined = times.joined(separator: isChinese ? "、" : ", ")
            return isChinese ? "每小时第 \(joined) 分" : "Hourly at :\(joined)"
        }

        if let minuteStep, minuteStep > 0, let hourRange = parseRange(parsed.hourRaw),
           let prefix = describeDayPrefix(parsed, isChinese: isChinese) {
            let rangeText = "\(pad2(hourRange.0)):00–\(pad2(hourRange.1)):59"
            let intervalText = minuteStep == 1
                ? (isChinese ? "每分钟" : "every minute")
                : (isChinese ? "每 \(minuteStep) 分钟" : "every \(minuteStep) min")
            return isChinese ? "\(prefix) \(rangeText) \(intervalText)" : "\(prefix), \(rangeText) \(intervalText)"
        }

        let minutePlain = isNumberList(parsed.minuteRaw)
        let hourPlain = isNumberList(parsed.hourRaw)
        if minutePlain && hourPlain && !parsed.months.isEmpty {
            let times = buildTimes(hours: parsed.hours, minutes: parsed.minutes)
            let joinedTimesZh = times.joined(separator: "、")
            let joinedTimesEn = times.joined(separator: ", ")

            if domMonthDowAllWildcard {
                return isChinese ? "每天 \(joinedTimesZh)" : "Daily at \(joinedTimesEn)"
            }
            if isWildcard(parsed.domRaw), isWildcard(parsed.monthRaw), !isWildcard(parsed.dowRaw) {
                if parsed.dow == [1, 2, 3, 4, 5] {
                    return isChinese ? "工作日 \(joinedTimesZh)" : "Weekdays at \(joinedTimesEn)"
                }
                if parsed.dow == [0, 6] {
                    return isChinese ? "周末 \(joinedTimesZh)" : "Weekends at \(joinedTimesEn)"
                }
                return isChinese
                    ? "\(weekdaysZhPrefix(parsed.dow)) \(joinedTimesZh)"
                    : "\(weekdaysEnPrefix(parsed.dow)) at \(joinedTimesEn)"
            }
            if !isWildcard(parsed.domRaw), isWildcard(parsed.monthRaw), isWildcard(parsed.dowRaw) {
                if parsed.dom.count == 1 {
                    return isChinese
                        ? "每月 \(parsed.dom[0]) 日 \(joinedTimesZh)"
                        : "Monthly on day \(parsed.dom[0]) at \(joinedTimesEn)"
                }
                let daysZh = parsed.dom.map(String.init).joined(separator: "、")
                let daysEn = parsed.dom.map(String.init).joined(separator: ", ")
                return isChinese
                    ? "每月 \(daysZh) 日 \(joinedTimesZh)"
                    : "Monthly on days \(daysEn) at \(joinedTimesEn)"
            }
            if !isWildcard(parsed.domRaw), !isWildcard(parsed.monthRaw), isWildcard(parsed.dowRaw),
               parsed.months.count == 1, parsed.dom.count == 1 {
                let month = parsed.months[0]
                let day = parsed.dom[0]
                if isChinese {
                    return "每年 \(month) 月 \(day) 日 \(joinedTimesZh)"
                }
                return "Yearly on \(monthEnShort[month - 1]) \(day) at \(joinedTimesEn)"
            }
        }
        return raw
    }

    public static func describeTrigger(
        triggerType: String,
        cron: String,
        triggerDescription: String?,
        isChinese: Bool
    ) -> String {
        let kind = triggerType.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        switch kind {
        case "webhook":
            return isChinese ? "当 Webhook 被触发时" : "When webhook is triggered"
        case "event":
            if let desc = triggerDescription?.trimmingCharacters(in: .whitespacesAndNewlines), !desc.isEmpty {
                return desc
            }
            return isChinese ? "当事件触发时" : "When event occurs"
        case "manual":
            return isChinese ? "仅手动触发" : "Manual trigger"
        default:
            return describeCron(cron, isChinese: isChinese)
        }
    }

    private static func resolveZone(_ timeZoneId: String?) -> TimeZone {
        if let timeZoneId, !timeZoneId.trimmingCharacters(in: .whitespaces).isEmpty,
           let tz = TimeZone(identifier: timeZoneId.trimmingCharacters(in: .whitespaces)) {
            return tz
        }
        return TimeZone.current
    }

    public static func formatNextRun(
        nextRunAtMs: Int64?,
        isChinese: Bool,
        timeZoneId: String?,
        now: Date = Date()
    ) -> String? {
        guard let ms = nextRunAtMs, ms > 0 else { return nil }
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        guard ms >= nowMs - 60_000 else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = resolveZone(timeZoneId)
        let targetDate = Date(timeIntervalSince1970: Double(ms) / 1000)
        let target = calendar.dateComponents([.year, .month, .day, .hour, .minute, .weekday], from: targetDate)
        let current = calendar.dateComponents([.year, .month, .day], from: now)
        guard let targetDay = calendar.date(from: DateComponents(year: target.year, month: target.month, day: target.day)),
              let currentDay = calendar.date(from: DateComponents(year: current.year, month: current.month, day: current.day))
        else { return nil }
        let diffDays = calendar.dateComponents([.day], from: currentDay, to: targetDay).day ?? 0
        let hhmm = "\(pad2(target.hour ?? 0)):\(pad2(target.minute ?? 0))"
        let dow = ((target.weekday ?? 1) - 1) % 7

        if diffDays <= 0 { return isChinese ? "今天 \(hhmm)" : "Today \(hhmm)" }
        if diffDays == 1 { return isChinese ? "明天 \(hhmm)" : "Tomorrow \(hhmm)" }
        if (2...6).contains(diffDays) {
            return isChinese ? "周\(weekdayZh[dow]) \(hhmm)" : "\(weekdayEnShort[dow]) \(hhmm)"
        }
        if target.year == current.year {
            let month = target.month ?? 1
            let day = target.day ?? 1
            return isChinese
                ? "\(month)月\(day)日 \(hhmm)"
                : "\(monthEnShort[month - 1]) \(day), \(hhmm)"
        }
        let year = target.year ?? 1970
        let month = target.month ?? 1
        let day = target.day ?? 1
        return isChinese
            ? "\(year)年\(month)月\(day)日 \(hhmm)"
            : "\(year)-\(pad2(month))-\(pad2(day)) \(hhmm)"
    }

    public static func formatNextRunFull(
        nextRunAtMs: Int64?,
        isChinese: Bool,
        timeZoneId: String?,
        now: Date = Date()
    ) -> String? {
        guard let ms = nextRunAtMs, ms > 0 else { return nil }
        let nowMs = Int64(now.timeIntervalSince1970 * 1000)
        guard ms >= nowMs - 60_000 else { return nil }
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = resolveZone(timeZoneId)
        let targetDate = Date(timeIntervalSince1970: Double(ms) / 1000)
        let target = calendar.dateComponents([.year, .month, .day, .hour, .minute, .weekday], from: targetDate)
        let current = calendar.dateComponents([.year], from: now)
        let hhmm = "\(pad2(target.hour ?? 0)):\(pad2(target.minute ?? 0))"
        let dow = ((target.weekday ?? 1) - 1) % 7
        let year = target.year ?? 1970
        let month = target.month ?? 1
        let day = target.day ?? 1
        let sameYear = year == current.year
        if isChinese {
            let datePart = sameYear ? "\(month)月\(day)日" : "\(year)年\(month)月\(day)日"
            return "\(datePart) 周\(weekdayZh[dow]) \(hhmm)"
        }
        let monthDay = "\(monthEnShort[month - 1]) \(day)"
        let datePart = sameYear ? monthDay : "\(monthDay) \(year)"
        return "\(weekdayEnShort[dow]), \(datePart), \(hhmm)"
    }
}

public enum RoutineUnattendedPolicy: String, CaseIterable, Sendable, Hashable {
    case ask = "ask"
    case allowReadOnly = "allow-read-only"
    case skip = "skip"
    case allowAll = "allow-all"

    public static func normalize(_ raw: String?) -> RoutineUnattendedPolicy {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              let parsed = RoutineUnattendedPolicy(rawValue: trimmed) else {
            return .ask
        }
        return parsed
    }

    public static func availablePolicies(isAdmin _: Bool) -> [RoutineUnattendedPolicy] {
        [.ask, .allowReadOnly, .skip, .allowAll]
    }

    public func label(isChinese: Bool, isAdmin: Bool = true) -> String {
        switch self {
        case .ask:
            return isChinese ? "ask — 弹出审批卡" : "ask — Prompt for approval"
        case .allowReadOnly:
            return isChinese ? "allow-read-only — 仅放行只读" : "allow-read-only — Auto-allow read-only"
        case .skip:
            return isChinese ? "skip — 自动跳过" : "skip — Skip gated actions"
        case .allowAll:
            if isAdmin {
                return isChinese ? "allow-all — 全部放行（仅管理员）" : "allow-all — Allow all (admin only)"
            }
            return isChinese
                ? "allow-all — 自动放行（仅个人与常规工具）"
                : "allow-all — Auto-allow (personal & standard tools)"
        }
    }

    public func shortLabel(isChinese: Bool, isAdmin: Bool = true) -> String {
        switch self {
        case .ask:
            return isChinese ? "弹出审批" : "Ask"
        case .allowReadOnly:
            return isChinese ? "仅放行只读" : "Read-only"
        case .skip:
            return isChinese ? "自动跳过" : "Skip"
        case .allowAll:
            if isAdmin {
                return isChinese ? "全部放行" : "Allow all"
            }
            return isChinese ? "自动放行（个人）" : "Auto-allow (personal)"
        }
    }

    public func descriptionText(isChinese: Bool, isAdmin: Bool = true) -> String {
        switch self {
        case .ask:
            return isChinese
                ? "遇到需审批操作时弹出审批卡等待人工确认（超时将安全跳过）。"
                : "Prompts with an approval card for gated actions (expires safely if unattended)."
        case .allowReadOnly:
            return isChinese
                ? "自动放行只读工具与安全只读命令，写入或高风险操作仍需审批。"
                : "Auto-allows verified read-only tools/commands; mutating actions still require approval."
        case .skip:
            return isChinese
                ? "遇到需要审批的操作时直接跳过，不阻塞任务执行。"
                : "Skips any approval-gated action immediately without blocking."
        case .allowAll:
            if isAdmin {
                return isChinese
                    ? "自动放行全部运行时审批（仅管理员可配置，仍受全局拦截与角色禁用策略约束）。"
                    : "Auto-allows all runtime approval prompts (admin-only; global block & role deny policies still apply)."
            }
            return isChinese
                ? "自动放行你个人的非特权连接器/MCP 与常规内置工具；Bot 电脑/桌面自动化（box_*/await_shell/send_file/computer_*/cua_*/acp_*/oasis_*）、管理员共享连接器、Host 级插件写操作及角色禁用工具仍需审批。"
                : "Auto-allows your personal non-privileged connectors/MCP and standard built-in tools; Bot computer/desktop automation (box_*, await_shell, send_file, computer_*, cua_*, acp_*, oasis_*), admin-shared connectors, Host plugin write actions, and role-denied tools still require approval."
        }
    }

    public static func riskWarning(isAdmin: Bool, isChinese: Bool) -> String {
        if !isAdmin {
            return isChinese
                ? "提示：无人值守期间将自动放行你个人的非特权连接器/MCP 与常规内置工具。以下排除项仍需人工审批（不会自动放行）：Bot 电脑/沙盒/桌面自动化（box_*、await_shell、send_file、computer_*、cua_*、acp_*、oasis_*）、管理员共享连接器、Host 级全局插件写操作，以及角色禁用工具（如 message_agent）。"
                : "Note: Your personal non-privileged connectors/MCP and standard built-in tools will run without manual approval during unattended runs. Exclusions still requiring approval: Bot computer/sandbox/desktop automation (box_*, await_shell, send_file, computer_*, cua_*, acp_*, oasis_*), admin-shared connectors, Host global plugin write actions, and role-denied tools (e.g. message_agent)."
        }
        return isChinese
            ? "高危选项：allow-all 会在无人值守期间自动放行全部需审批的工具与命令，请仅在可信任务中开启（不放开角色禁用工具如 message_agent）。"
            : "High risk: allow-all auto-approves all gated tools and commands during unattended runs. Enable only for trusted routines (role-denied tools like message_agent remain blocked)."
    }
}
