import Foundation
import Testing
@testable import RokBotCore

@Suite("Routine Schedule Formatter")
struct RoutineScheduleFormatterTests {
    @Test("formats common cron schedules in Chinese and English")
    func formatsCommonSchedules() {
        let cases: [(String, String, String)] = [
            ("* * * * *", "每分钟", "Every minute"),
            ("*/10 * * * *", "每 10 分钟", "Every 10 minutes"),
            ("0 * * * *", "每小时", "Every hour"),
            ("15 * * * *", "每小时第 15 分", "Hourly at :15"),
            ("0 */2 * * *", "每 2 小时", "Every 2 hours"),
            ("30 */2 * * *", "每 2 小时（:30）", "Every 2 hours at :30"),
            ("0 9 * * *", "每天 09:00", "Daily at 09:00"),
            ("0 9,21 * * *", "每天 09:00、21:00", "Daily at 09:00, 21:00"),
            ("0 15 * * 1-5", "工作日 15:00", "Weekdays at 15:00"),
            ("0 9 * * 0,6", "周末 09:00", "Weekends at 09:00"),
            ("0 9 * * 6,7", "周末 09:00", "Weekends at 09:00"),
            ("0 9 * * 0,7", "每周日 09:00", "Sundays at 09:00"),
            ("0 4 * * 0", "每周日 04:00", "Sundays at 04:00"),
            ("0 4 * * 7", "每周日 04:00", "Sundays at 04:00"),
            ("0 9 * * 1,3,5", "每周一、三、五 09:00", "Mon, Wed, Fri at 09:00"),
            ("0 10 15 * *", "每月 15 日 10:00", "Monthly on day 15 at 10:00"),
            ("0 10 1,15 * *", "每月 1、15 日 10:00", "Monthly on days 1, 15 at 10:00"),
            ("0 20 28 12 *", "每年 12 月 28 日 20:00", "Yearly on Dec 28 at 20:00"),
            ("*/10 9-22 1 * *", "每月 1 日 09:00–22:59 每 10 分钟", "Day 1 monthly, 09:00–22:59 every 10 min"),
            ("*/15 9-18 * * 1-5", "工作日 09:00–18:59 每 15 分钟", "Weekdays, 09:00–18:59 every 15 min"),
            ("*/30 8-20 * * *", "每天 08:00–20:59 每 30 分钟", "Daily, 08:00–20:59 every 30 min"),
            ("10 22 * * *", "每天 22:10", "Daily at 22:10"),
        ]
        for (cron, zh, en) in cases {
            #expect(RoutineScheduleFormatter.describeCron(cron, isChinese: true) == zh)
            #expect(RoutineScheduleFormatter.describeCron(cron, isChinese: false) == en)
        }
    }

    @Test("formats macros and falls back safely")
    func formatsMacros() {
        #expect(RoutineScheduleFormatter.normalizeMacro("@hourly") == "0 * * * *")
        #expect(RoutineScheduleFormatter.normalizeMacro("@daily") == "0 0 * * *")
        #expect(RoutineScheduleFormatter.normalizeMacro("@weekly") == "0 0 * * 0")
        #expect(RoutineScheduleFormatter.normalizeMacro("@monthly") == "0 0 1 * *")
        #expect(RoutineScheduleFormatter.normalizeMacro("@yearly") == "0 0 1 1 *")
        #expect(RoutineScheduleFormatter.normalizeMacro("@every 10m") == "*/10 * * * *")
        #expect(RoutineScheduleFormatter.normalizeMacro("@every 2h") == "0 */2 * * *")
        #expect(RoutineScheduleFormatter.normalizeMacro("@every 10 m") == "*/10 * * * *")
        #expect(RoutineScheduleFormatter.normalizeMacro("@every 2 h") == "0 */2 * * *")
        #expect(RoutineScheduleFormatter.describeCron("@every 10 m", isChinese: true) == "每 10 分钟")
        #expect(RoutineScheduleFormatter.describeCron("@every 2 h", isChinese: false) == "Every 2 hours")
        #expect(RoutineScheduleFormatter.normalizeMacro("@every 0m") == "@every 0m")
        #expect(RoutineScheduleFormatter.describeCron("@hourly", isChinese: true) == "每小时")
        #expect(RoutineScheduleFormatter.describeCron("@daily", isChinese: false) == "Daily at 00:00")
        #expect(RoutineScheduleFormatter.describeCron("@weekly", isChinese: true) == "每周日 00:00")
        #expect(RoutineScheduleFormatter.describeCron("@monthly", isChinese: false) == "Monthly on day 1 at 00:00")
        #expect(RoutineScheduleFormatter.describeCron("@yearly", isChinese: true) == "每年 1 月 1 日 00:00")
        #expect(RoutineScheduleFormatter.describeCron("not a cron", isChinese: true) == "not a cron")
        #expect(RoutineScheduleFormatter.describeCron("1,2,3 4-5 1 * 2", isChinese: false) == "1,2,3 4-5 1 * 2")
    }

    @Test("validates cron expressions with weekday 7")
    func validatesCron() {
        #expect(RoutineScheduleFormatter.isValidCron("0 4 * * 7"))
        #expect(RoutineScheduleFormatter.isValidCron("0 4 * * 5-7"))
        #expect(RoutineScheduleFormatter.isValidCron("@every 15m"))
        #expect(!RoutineScheduleFormatter.isValidCron("0 4 * * 8"))
        #expect(!RoutineScheduleFormatter.isValidCron("60 * * * *"))
        #expect(!RoutineScheduleFormatter.isValidCron(""))
    }

    @Test("describes all trigger types")
    func describesTriggers() {
        #expect(
            RoutineScheduleFormatter.describeTrigger(
                triggerType: "webhook", cron: "", triggerDescription: nil, isChinese: true
            ) == "当 Webhook 被触发时"
        )
        #expect(
            RoutineScheduleFormatter.describeTrigger(
                triggerType: "webhook", cron: "", triggerDescription: nil, isChinese: false
            ) == "When webhook is triggered"
        )
        #expect(
            RoutineScheduleFormatter.describeTrigger(
                triggerType: "event", cron: "", triggerDescription: "On message", isChinese: false
            ) == "On message"
        )
        #expect(
            RoutineScheduleFormatter.describeTrigger(
                triggerType: "event", cron: "", triggerDescription: nil, isChinese: true
            ) == "当事件触发时"
        )
        #expect(
            RoutineScheduleFormatter.describeTrigger(
                triggerType: "manual", cron: "", triggerDescription: nil, isChinese: true
            ) == "仅手动触发"
        )
        #expect(
            RoutineScheduleFormatter.describeTrigger(
                triggerType: "manual", cron: "", triggerDescription: nil, isChinese: false
            ) == "Manual trigger"
        )
        #expect(
            RoutineScheduleFormatter.describeTrigger(
                triggerType: "cron", cron: "0 4 * * 0", triggerDescription: nil, isChinese: true
            ) == "每周日 04:00"
        )
    }

    @Test("formats next run with timezone awareness")
    func formatsNextRun() throws {
        let now = try #require(ISO8601DateFormatter().date(from: "2026-12-26T12:00:00Z"))
        // 2026-12-26 20:00 UTC == 2026-12-27 04:00 Asia/Shanghai
        let nextMs = Int64(try #require(ISO8601DateFormatter().date(from: "2026-12-26T20:00:00Z")).timeIntervalSince1970 * 1000)

        #expect(
            RoutineScheduleFormatter.formatNextRun(
                nextRunAtMs: nextMs, isChinese: true, timeZoneId: "Asia/Shanghai", now: now
            ) == "明天 04:00"
        )
        #expect(
            RoutineScheduleFormatter.formatNextRun(
                nextRunAtMs: nextMs, isChinese: false, timeZoneId: "Asia/Shanghai", now: now
            ) == "Tomorrow 04:00"
        )
        #expect(
            RoutineScheduleFormatter.formatNextRun(
                nextRunAtMs: nextMs, isChinese: true, timeZoneId: "UTC", now: now
            ) == "今天 20:00"
        )
        #expect(
            RoutineScheduleFormatter.formatNextRunFull(
                nextRunAtMs: nextMs, isChinese: true, timeZoneId: "Asia/Shanghai", now: now
            ) == "12月27日 周日 04:00"
        )
        #expect(
            RoutineScheduleFormatter.formatNextRunFull(
                nextRunAtMs: nextMs, isChinese: false, timeZoneId: "Asia/Shanghai", now: now
            ) == "Sun, Dec 27, 04:00"
        )

        let inThreeDays = Int64(try #require(ISO8601DateFormatter().date(from: "2026-12-29T15:30:00Z")).timeIntervalSince1970 * 1000)
        #expect(
            RoutineScheduleFormatter.formatNextRun(
                nextRunAtMs: inThreeDays, isChinese: true, timeZoneId: "UTC", now: now
            ) == "周二 15:30"
        )
        #expect(
            RoutineScheduleFormatter.formatNextRun(
                nextRunAtMs: inThreeDays, isChinese: false, timeZoneId: "UTC", now: now
            ) == "Tue 15:30"
        )

        let nextYear = Int64(try #require(ISO8601DateFormatter().date(from: "2027-01-15T09:05:00Z")).timeIntervalSince1970 * 1000)
        #expect(
            RoutineScheduleFormatter.formatNextRun(
                nextRunAtMs: nextYear, isChinese: true, timeZoneId: "UTC", now: now
            ) == "2027年1月15日 09:05"
        )
        #expect(
            RoutineScheduleFormatter.formatNextRun(
                nextRunAtMs: nextYear, isChinese: false, timeZoneId: "UTC", now: now
            ) == "2027-01-15 09:05"
        )

        let earlyNow = try #require(ISO8601DateFormatter().date(from: "2026-01-05T12:00:00Z"))
        let laterThisYear = Int64(try #require(ISO8601DateFormatter().date(from: "2026-12-28T20:00:00Z")).timeIntervalSince1970 * 1000)
        #expect(
            RoutineScheduleFormatter.formatNextRun(
                nextRunAtMs: laterThisYear, isChinese: true, timeZoneId: "UTC", now: earlyNow
            ) == "12月28日 20:00"
        )
        #expect(
            RoutineScheduleFormatter.formatNextRun(
                nextRunAtMs: laterThisYear, isChinese: false, timeZoneId: "UTC", now: earlyNow
            ) == "Dec 28, 20:00"
        )

        #expect(RoutineScheduleFormatter.formatNextRun(nextRunAtMs: nil, isChinese: true, timeZoneId: "UTC", now: now) == nil)
        #expect(RoutineScheduleFormatter.formatNextRun(nextRunAtMs: 0, isChinese: true, timeZoneId: "UTC", now: now) == nil)
        let past = Int64((now.timeIntervalSince1970 - 120) * 1000)
        #expect(RoutineScheduleFormatter.formatNextRun(nextRunAtMs: past, isChinese: true, timeZoneId: "UTC", now: now) == nil)
    }

    @Test("visual hourly round-trips to canonical cron")
    func visualHourlyRoundTrip() {
        let atZero = RoutineScheduleFormatter.parseCronToVisual("0 * * * *")
        #expect(atZero.frequency == .hourly)
        #expect(atZero.minute == 0)
        #expect(RoutineScheduleFormatter.buildCronFromVisual(atZero) == "0 * * * *")

        let atFifteen = RoutineScheduleFormatter.parseCronToVisual("15 * * * *")
        #expect(atFifteen.frequency == .hourly)
        #expect(atFifteen.minute == 15)
        #expect(RoutineScheduleFormatter.buildCronFromVisual(atFifteen) == "15 * * * *")

        let stepOne = RoutineScheduleFormatter.parseCronToVisual("0 */1 * * *")
        #expect(stepOne.frequency == .hourly)
        #expect(stepOne.minute == 0)
        #expect(RoutineScheduleFormatter.buildCronFromVisual(stepOne) == "0 * * * *")
    }

    @Test("visual daily round-trips including arbitrary minutes")
    func visualDailyRoundTrip() {
        let daily = RoutineScheduleFormatter.parseCronToVisual("55 19 * * *")
        #expect(daily.frequency == .daily)
        #expect(daily.hour == 19)
        #expect(daily.minute == 55)
        #expect(RoutineScheduleFormatter.buildCronFromVisual(daily) == "55 19 * * *")

        let fromMacro = RoutineScheduleFormatter.parseCronToVisual("@daily")
        #expect(fromMacro.frequency == .daily)
        #expect(fromMacro.hour == 0)
        #expect(fromMacro.minute == 0)
        #expect(RoutineScheduleFormatter.buildCronFromVisual(fromMacro) == "0 0 * * *")
    }

    @Test("visual weekdays round-trips")
    func visualWeekdaysRoundTrip() {
        let weekdays = RoutineScheduleFormatter.parseCronToVisual("30 8 * * 1-5")
        #expect(weekdays.frequency == .weekdays)
        #expect(weekdays.hour == 8)
        #expect(weekdays.minute == 30)
        #expect(weekdays.weekdays == [1, 2, 3, 4, 5])
        #expect(RoutineScheduleFormatter.buildCronFromVisual(weekdays) == "30 8 * * 1-5")
    }

    @Test("visual weekly round-trips with multi-select and Sunday normalization")
    func visualWeeklyRoundTrip() {
        let sunday = RoutineScheduleFormatter.parseCronToVisual("0 4 * * 0")
        #expect(sunday.frequency == .weekly)
        #expect(sunday.hour == 4)
        #expect(sunday.minute == 0)
        #expect(sunday.weekdays == [0])
        #expect(RoutineScheduleFormatter.buildCronFromVisual(sunday) == "0 4 * * 0")

        let seven = RoutineScheduleFormatter.parseCronToVisual("0 4 * * 7")
        #expect(seven.frequency == .weekly)
        #expect(seven.weekdays == [0])
        #expect(RoutineScheduleFormatter.buildCronFromVisual(seven) == "0 4 * * 0")

        let multi = RoutineScheduleFormatter.parseCronToVisual("0 9 * * 1,3,5")
        #expect(multi.frequency == .weekly)
        #expect(multi.weekdays == [1, 3, 5])
        #expect(RoutineScheduleFormatter.buildCronFromVisual(multi) == "0 9 * * 1,3,5")

        let emptyDays = VisualCronState(
            frequency: .weekly,
            hour: 9,
            minute: 30,
            weekdays: [],
            customCron: ""
        )
        #expect(RoutineScheduleFormatter.buildCronFromVisual(emptyDays) == "30 9 * * 1")

        let fromMacro = RoutineScheduleFormatter.parseCronToVisual("@weekly")
        #expect(fromMacro.frequency == .weekly)
        #expect(fromMacro.weekdays == [0])
        #expect(RoutineScheduleFormatter.buildCronFromVisual(fromMacro) == "0 0 * * 0")
    }

    @Test("visual monthly round-trips")
    func visualMonthlyRoundTrip() {
        let monthly = RoutineScheduleFormatter.parseCronToVisual("0 10 15 * *")
        #expect(monthly.frequency == .monthly)
        #expect(monthly.hour == 10)
        #expect(monthly.minute == 0)
        #expect(monthly.dayOfMonth == 15)
        #expect(RoutineScheduleFormatter.buildCronFromVisual(monthly) == "0 10 15 * *")

        let late = RoutineScheduleFormatter.parseCronToVisual("55 19 31 * *")
        #expect(late.frequency == .monthly)
        #expect(late.hour == 19)
        #expect(late.minute == 55)
        #expect(late.dayOfMonth == 31)
        #expect(RoutineScheduleFormatter.buildCronFromVisual(late) == "55 19 31 * *")

        let fromMacro = RoutineScheduleFormatter.parseCronToVisual("@monthly")
        #expect(fromMacro.frequency == .monthly)
        #expect(fromMacro.dayOfMonth == 1)
        #expect(fromMacro.hour == 0)
        #expect(fromMacro.minute == 0)
    }

    @Test("visual interval round-trips for minutes and hours")
    func visualIntervalRoundTrip() {
        let everyMinute = RoutineScheduleFormatter.parseCronToVisual("* * * * *")
        #expect(everyMinute.frequency == .interval)
        #expect(everyMinute.intervalUnit == .minute)
        #expect(everyMinute.intervalValue == 1)
        #expect(RoutineScheduleFormatter.buildCronFromVisual(everyMinute) == "* * * * *")

        let everyTen = RoutineScheduleFormatter.parseCronToVisual("*/10 * * * *")
        #expect(everyTen.frequency == .interval)
        #expect(everyTen.intervalUnit == .minute)
        #expect(everyTen.intervalValue == 10)
        #expect(RoutineScheduleFormatter.buildCronFromVisual(everyTen) == "*/10 * * * *")

        let everyTwoHours = RoutineScheduleFormatter.parseCronToVisual("0 */2 * * *")
        #expect(everyTwoHours.frequency == .interval)
        #expect(everyTwoHours.intervalUnit == .hour)
        #expect(everyTwoHours.intervalValue == 2)
        #expect(everyTwoHours.minute == 0)
        #expect(RoutineScheduleFormatter.buildCronFromVisual(everyTwoHours) == "0 */2 * * *")

        let everyThreeHoursAtThirty = RoutineScheduleFormatter.parseCronToVisual("30 */3 * * *")
        #expect(everyThreeHoursAtThirty.frequency == .interval)
        #expect(everyThreeHoursAtThirty.intervalUnit == .hour)
        #expect(everyThreeHoursAtThirty.intervalValue == 3)
        #expect(everyThreeHoursAtThirty.minute == 30)
        #expect(RoutineScheduleFormatter.buildCronFromVisual(everyThreeHoursAtThirty) == "30 */3 * * *")

        let fromMacro = RoutineScheduleFormatter.parseCronToVisual("@every 10m")
        #expect(fromMacro.frequency == .interval)
        #expect(fromMacro.intervalUnit == .minute)
        #expect(fromMacro.intervalValue == 10)
        #expect(RoutineScheduleFormatter.buildCronFromVisual(fromMacro) == "*/10 * * * *")

        let fromHourMacro = RoutineScheduleFormatter.parseCronToVisual("@every 2h")
        #expect(fromHourMacro.frequency == .interval)
        #expect(fromHourMacro.intervalUnit == .hour)
        #expect(fromHourMacro.intervalValue == 2)
        #expect(RoutineScheduleFormatter.buildCronFromVisual(fromHourMacro) == "0 */2 * * *")
    }

    @Test("complex or invalid expressions fall back to custom without loss")
    func visualCustomRoundTrip() {
        let complexCases = [
            "*/10 9-22 1 * *",
            "0 20 28 12 *",
            "*/15 9-18 * * 1-5",
            "not a cron",
            "71 * * * *",
        ]
        for cron in complexCases {
            let state = RoutineScheduleFormatter.parseCronToVisual(cron)
            #expect(state.frequency == .custom)
            #expect(state.customCron == cron)
            #expect(RoutineScheduleFormatter.buildCronFromVisual(state) == cron)
        }

        let empty = RoutineScheduleFormatter.parseCronToVisual("")
        #expect(empty.frequency == .custom)
        #expect(empty.customCron == "")
        #expect(RoutineScheduleFormatter.buildCronFromVisual(empty) == "")
    }

    @Test("unattended policy normalizes, exposes role-scoped allow-all, and provides descriptions")
    func unattendedPolicyContracts() {
        #expect(RoutineUnattendedPolicy.normalize(nil) == .ask)
        #expect(RoutineUnattendedPolicy.normalize("unknown") == .ask)
        #expect(RoutineUnattendedPolicy.normalize("allow-read-only") == .allowReadOnly)
        #expect(RoutineUnattendedPolicy.normalize("SKIP") == .skip)
        #expect(RoutineUnattendedPolicy.normalize("allow-all") == .allowAll)

        let memberPolicies = RoutineUnattendedPolicy.availablePolicies(isAdmin: false)
        #expect(memberPolicies == [.ask, .allowReadOnly, .skip, .allowAll])

        let adminPolicies = RoutineUnattendedPolicy.availablePolicies(isAdmin: true)
        #expect(adminPolicies == [.ask, .allowReadOnly, .skip, .allowAll])

        #expect(RoutineUnattendedPolicy.allowAll.label(isChinese: true, isAdmin: true).contains("仅管理员"))
        #expect(RoutineUnattendedPolicy.allowAll.descriptionText(isChinese: false, isAdmin: true).contains("admin-only"))
        #expect(RoutineUnattendedPolicy.allowAll.label(isChinese: true, isAdmin: false).contains("仅个人与常规工具"))
        #expect(RoutineUnattendedPolicy.allowAll.descriptionText(isChinese: false, isAdmin: false).contains("admin-shared connectors"))
        #expect(RoutineUnattendedPolicy.riskWarning(isAdmin: true, isChinese: true).contains("高危"))
        #expect(RoutineUnattendedPolicy.riskWarning(isAdmin: false, isChinese: true).contains("管理员共享连接器"))
        #expect(RoutineUnattendedPolicy.riskWarning(isAdmin: false, isChinese: false).contains("admin-shared connectors"))
    }
}
