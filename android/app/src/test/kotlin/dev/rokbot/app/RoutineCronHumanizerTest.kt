package dev.rokbot.app

import dev.rokbot.app.data.model.AutomationItem
import dev.rokbot.app.ui.detail.RoutineVisualCronState
import dev.rokbot.app.ui.detail.availableUnattendedPolicies
import dev.rokbot.app.ui.detail.buildVisualCronFromState
import dev.rokbot.app.ui.detail.describeRoutineCron
import dev.rokbot.app.ui.detail.describeRoutineTrigger
import dev.rokbot.app.ui.detail.formatRoutineNextRun
import dev.rokbot.app.ui.detail.formatRoutineNextRunFull
import dev.rokbot.app.ui.detail.isValidCronKt
import dev.rokbot.app.ui.detail.isValidRoutineCron
import dev.rokbot.app.ui.detail.normalizeCronMacroKt
import dev.rokbot.app.ui.detail.normalizeUnattendedPolicy
import dev.rokbot.app.ui.detail.parseRoutineCronVisual
import dev.rokbot.app.ui.detail.unattendedPolicyDescription
import dev.rokbot.app.ui.detail.unattendedPolicyLabel
import dev.rokbot.app.ui.detail.unattendedPolicyRiskWarning
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

class RoutineCronHumanizerTest {

    @Test
    fun formatsCommonSchedulesInChineseAndEnglish() {
        assertEquals("每分钟", describeRoutineCron("* * * * *", true))
        assertEquals("Every minute", describeRoutineCron("* * * * *", false))
        assertEquals("每 10 分钟", describeRoutineCron("*/10 * * * *", true))
        assertEquals("Every 10 minutes", describeRoutineCron("*/10 * * * *", false))
        assertEquals("每小时", describeRoutineCron("0 * * * *", true))
        assertEquals("每小时第 15 分", describeRoutineCron("15 * * * *", true))
        assertEquals("Hourly at :15", describeRoutineCron("15 * * * *", false))
        assertEquals("每 2 小时", describeRoutineCron("0 */2 * * *", true))
        assertEquals("Every 2 hours", describeRoutineCron("0 */2 * * *", false))
        assertEquals("每 2 小时（:30）", describeRoutineCron("30 */2 * * *", true))
        assertEquals("Every 2 hours at :30", describeRoutineCron("30 */2 * * *", false))
        assertEquals("每天 09:00", describeRoutineCron("0 9 * * *", true))
        assertEquals("Daily at 09:00", describeRoutineCron("0 9 * * *", false))
        assertEquals("每天 09:00、21:00", describeRoutineCron("0 9,21 * * *", true))
        assertEquals("Daily at 09:00, 21:00", describeRoutineCron("0 9,21 * * *", false))
        assertEquals("工作日 15:00", describeRoutineCron("0 15 * * 1-5", true))
        assertEquals("Weekdays at 15:00", describeRoutineCron("0 15 * * 1-5", false))
        assertEquals("周末 09:00", describeRoutineCron("0 9 * * 0,6", true))
        assertEquals("Weekends at 09:00", describeRoutineCron("0 9 * * 0,6", false))
        assertEquals("周末 09:00", describeRoutineCron("0 9 * * 6,7", true))
        assertEquals("Weekends at 09:00", describeRoutineCron("0 9 * * 6,7", false))
        assertEquals("每周日 09:00", describeRoutineCron("0 9 * * 0,7", true))
        assertEquals("Sundays at 09:00", describeRoutineCron("0 9 * * 0,7", false))
        assertEquals("每周日 04:00", describeRoutineCron("0 4 * * 0", true))
        assertEquals("每周日 04:00", describeRoutineCron("0 4 * * 7", true))
        assertEquals("Sundays at 04:00", describeRoutineCron("0 4 * * 0", false))
        assertEquals("每周一、三、五 09:00", describeRoutineCron("0 9 * * 1,3,5", true))
        assertEquals("Mon, Wed, Fri at 09:00", describeRoutineCron("0 9 * * 1,3,5", false))
        assertEquals("每周五、六、日 04:00", describeRoutineCron("0 4 * * 5-7", true))
        assertEquals("每月 15 日 10:00", describeRoutineCron("0 10 15 * *", true))
        assertEquals("Monthly on day 15 at 10:00", describeRoutineCron("0 10 15 * *", false))
        assertEquals("每月 1、15 日 10:00", describeRoutineCron("0 10 1,15 * *", true))
        assertEquals("每年 12 月 28 日 20:00", describeRoutineCron("0 20 28 12 *", true))
        assertEquals("Yearly on Dec 28 at 20:00", describeRoutineCron("0 20 28 12 *", false))
        assertEquals(
            "每月 1 日 09:00–22:59 每 10 分钟",
            describeRoutineCron("*/10 9-22 1 * *", true)
        )
        assertEquals(
            "Day 1 monthly, 09:00–22:59 every 10 min",
            describeRoutineCron("*/10 9-22 1 * *", false)
        )
        assertEquals("工作日 09:00–18:59 每 15 分钟", describeRoutineCron("*/15 9-18 * * 1-5", true))
        assertEquals("Weekdays, 09:00–18:59 every 15 min", describeRoutineCron("*/15 9-18 * * 1-5", false))
        assertEquals("每天 08:00–20:59 每 30 分钟", describeRoutineCron("*/30 8-20 * * *", true))
        assertEquals("每天 22:10", describeRoutineCron("10 22 * * *", true))
    }

    @Test
    fun formatsMacrosAndFallsBackSafely() {
        assertEquals("0 * * * *", normalizeCronMacroKt("@hourly"))
        assertEquals("0 0 * * *", normalizeCronMacroKt("@daily"))
        assertEquals("0 0 * * 0", normalizeCronMacroKt("@weekly"))
        assertEquals("0 0 1 * *", normalizeCronMacroKt("@monthly"))
        assertEquals("0 0 1 1 *", normalizeCronMacroKt("@yearly"))
        assertEquals("*/10 * * * *", normalizeCronMacroKt("@every 10m"))
        assertEquals("0 */2 * * *", normalizeCronMacroKt("@every 2h"))
        assertEquals("*/10 * * * *", normalizeCronMacroKt("@every 10 m"))
        assertEquals("0 */2 * * *", normalizeCronMacroKt("@every 2 h"))
        assertEquals("每小时", describeRoutineCron("@hourly", true))
        assertEquals("Daily at 00:00", describeRoutineCron("@daily", false))
        assertEquals("每周日 00:00", describeRoutineCron("@weekly", true))
        assertEquals("Monthly on day 1 at 00:00", describeRoutineCron("@monthly", false))
        assertEquals("每年 1 月 1 日 00:00", describeRoutineCron("@yearly", true))
        assertEquals("not a cron", describeRoutineCron("not a cron", true))
        assertEquals("1,2,3 4-5 1 * 2", describeRoutineCron("1,2,3 4-5 1 * 2", false))
    }

    @Test
    fun validatesCronWithWeekdaySeven() {
        assertTrue(isValidCronKt("0 4 * * 7"))
        assertTrue(isValidCronKt("0 4 * * 5-7"))
        assertTrue(isValidCronKt("@every 15m"))
        assertFalse(isValidCronKt("0 4 * * 8"))
        assertFalse(isValidCronKt("60 * * * *"))
    }

    @Test
    fun triggerDescriptionsCoverAllTypes() {
        assertEquals(
            "当 Webhook 被触发时",
            describeRoutineTrigger(AutomationItem(id = "a", triggerType = "webhook"), true)
        )
        assertEquals(
            "When webhook is triggered",
            describeRoutineTrigger(AutomationItem(id = "a", triggerType = "webhook"), false)
        )
        assertEquals(
            "On message",
            describeRoutineTrigger(
                AutomationItem(id = "b", triggerType = "event", triggerDescription = "On message"),
                false
            )
        )
        assertEquals(
            "仅手动触发",
            describeRoutineTrigger(AutomationItem(id = "c", triggerType = "manual"), true)
        )
        assertEquals(
            "每周日 04:00",
            describeRoutineTrigger(AutomationItem(id = "d", triggerType = "cron", cron = "0 4 * * 0"), true)
        )
    }

    @Test
    fun parsesVisualStateForEditing() {
        val weekly = parseRoutineCronVisual("0 4 * * 0")
        assertEquals("weekly", weekly.frequency)
        assertEquals(4, weekly.hour)
        assertEquals(0, weekly.minute)
        assertEquals(setOf(0), weekly.weekdays)

        val daily = parseRoutineCronVisual("0 9 * * *")
        assertEquals("daily", daily.frequency)
        assertEquals(9, daily.hour)
        assertEquals(0, daily.minute)

        val hourly = parseRoutineCronVisual("30 * * * *")
        assertEquals("hourly", hourly.frequency)
        assertEquals(30, hourly.minute)

        val complex = parseRoutineCronVisual("0 20 28 12 *")
        assertEquals("custom", complex.frequency)
        assertEquals("0 20 28 12 *", complex.customCron)
    }

    @Test
    fun roundTripsAllSevenVisualFrequencies() {
        val weeklySunday = parseRoutineCronVisual("0 4 * * 0")
        assertEquals("weekly", weeklySunday.frequency)
        assertEquals(setOf(0), weeklySunday.weekdays)
        assertEquals(4, weeklySunday.hour)
        assertEquals(0, weeklySunday.minute)
        assertEquals("0 4 * * 0", buildVisualCronFromState(weeklySunday))

        val weeklyMulti = parseRoutineCronVisual("0 9 * * 1,3,5")
        assertEquals("weekly", weeklyMulti.frequency)
        assertEquals(setOf(1, 3, 5), weeklyMulti.weekdays)
        assertEquals("0 9 * * 1,3,5", buildVisualCronFromState(weeklyMulti))

        val weekdays = parseRoutineCronVisual("0 15 * * 1-5")
        assertEquals("weekdays", weekdays.frequency)
        assertEquals(setOf(1, 2, 3, 4, 5), weekdays.weekdays)
        assertEquals(15, weekdays.hour)
        assertEquals("0 15 * * 1-5", buildVisualCronFromState(weekdays))

        val monthly = parseRoutineCronVisual("0 10 15 * *")
        assertEquals("monthly", monthly.frequency)
        assertEquals(15, monthly.dayOfMonth)
        assertEquals(10, monthly.hour)
        assertEquals("0 10 15 * *", buildVisualCronFromState(monthly))

        val minuteInterval = parseRoutineCronVisual("*/10 * * * *")
        assertEquals("interval", minuteInterval.frequency)
        assertEquals("minute", minuteInterval.intervalUnit)
        assertEquals(10, minuteInterval.intervalValue)
        assertEquals("*/10 * * * *", buildVisualCronFromState(minuteInterval))

        val hourInterval = parseRoutineCronVisual("0 */2 * * *")
        assertEquals("interval", hourInterval.frequency)
        assertEquals("hour", hourInterval.intervalUnit)
        assertEquals(2, hourInterval.intervalValue)
        assertEquals("0 */2 * * *", buildVisualCronFromState(hourInterval))

        val hourIntervalWithMinute = parseRoutineCronVisual("30 */3 * * *")
        assertEquals("interval", hourIntervalWithMinute.frequency)
        assertEquals("hour", hourIntervalWithMinute.intervalUnit)
        assertEquals(3, hourIntervalWithMinute.intervalValue)
        assertEquals(30, hourIntervalWithMinute.minute)
        assertEquals("30 */3 * * *", buildVisualCronFromState(hourIntervalWithMinute))

        val emptyWeekly = RoutineVisualCronState(
            frequency = "weekly",
            hour = 9,
            minute = 30,
            weekdays = emptySet(),
            customCron = ""
        )
        assertEquals("30 9 * * 1", buildVisualCronFromState(emptyWeekly))

        val hourly = parseRoutineCronVisual("15 * * * *")
        assertEquals("hourly", hourly.frequency)
        assertEquals(15, hourly.minute)
        assertEquals("15 * * * *", buildVisualCronFromState(hourly))

        val daily = parseRoutineCronVisual("0 9 * * *")
        assertEquals("daily", daily.frequency)
        assertEquals("0 9 * * *", buildVisualCronFromState(daily))

        val complexRange = parseRoutineCronVisual("*/10 9-22 1 * *")
        assertEquals("custom", complexRange.frequency)
        assertEquals("*/10 9-22 1 * *", complexRange.customCron)
        assertEquals("*/10 9-22 1 * *", buildVisualCronFromState(complexRange))

        val complexYearly = parseRoutineCronVisual("0 20 28 12 *")
        assertEquals("custom", complexYearly.frequency)
        assertEquals("0 20 28 12 *", complexYearly.customCron)
        assertEquals("0 20 28 12 *", buildVisualCronFromState(complexYearly))

        val custom = buildVisualCronFromState(
            weeklySunday.copy(frequency = "custom", customCron = "0 20 28 12 *")
        )
        assertEquals("0 20 28 12 *", custom)
    }

    @Test
    fun normalizesMacrosAndValidatesRoutineCron() {
        assertEquals("0 0 * * *", normalizeCronMacroKt("@daily"))
        assertEquals("*/10 * * * *", normalizeCronMacroKt("@every 10m"))
        assertEquals("0 */2 * * *", normalizeCronMacroKt("@every 2 h"))
        val macroVisual = parseRoutineCronVisual("@daily")
        assertEquals("daily", macroVisual.frequency)
        assertEquals("0 0 * * *", buildVisualCronFromState(macroVisual))

        assertTrue(isValidRoutineCron("0 9 * * *"))
        assertTrue(isValidRoutineCron("@daily"))
        assertTrue(isValidRoutineCron("@every 10m"))
        assertTrue(isValidRoutineCron("0 4 * * 7"))
        assertFalse(isValidRoutineCron("not a cron"))
        assertFalse(isValidRoutineCron("60 * * * *"))
        val invalid = parseRoutineCronVisual("not a cron")
        assertEquals("custom", invalid.frequency)
        assertEquals("not a cron", invalid.customCron)
    }

    @Test
    fun decodesEventTriggerForEditBackfill() {
        val json = """
            {"id":"e1","name":"Event","triggerType":"event","cron":"","enabled":true,"prompt":"Run","eventTrigger":{"event":"task.completed"}}
        """.trimIndent()
        val item = Json { ignoreUnknownKeys = true }.decodeFromString<AutomationItem>(json)
        assertEquals("task.completed", item.eventTrigger?.get("event")?.jsonPrimitive?.content)
    }

    @Test
    fun formatsNextRunWithTimezoneVoice() {
        val nowMs = Instant.parse("2026-12-26T12:00:00Z").toEpochMilli()
        val nextInstant = Instant.parse("2026-12-26T20:00:00Z").toEpochMilli()

        assertEquals("明天 04:00", formatRoutineNextRun(nextInstant, true, "Asia/Shanghai", nowMs))
        assertEquals("Tomorrow 04:00", formatRoutineNextRun(nextInstant, false, "Asia/Shanghai", nowMs))
        assertEquals("今天 20:00", formatRoutineNextRun(nextInstant, true, "UTC", nowMs))
        assertEquals("Today 20:00", formatRoutineNextRun(nextInstant, false, "UTC", nowMs))
        assertEquals(
            "12月27日 周日 04:00",
            formatRoutineNextRunFull(nextInstant, true, "Asia/Shanghai", nowMs)
        )
        assertEquals(
            "Sun, Dec 27, 04:00",
            formatRoutineNextRunFull(nextInstant, false, "Asia/Shanghai", nowMs)
        )

        val tomorrow = Instant.parse("2026-12-27T04:00:00Z").toEpochMilli()
        assertEquals("明天 04:00", formatRoutineNextRun(tomorrow, true, "UTC", nowMs))
        val nextYear = Instant.parse("2027-01-15T09:05:00Z").toEpochMilli()
        assertEquals("2027年1月15日 09:05", formatRoutineNextRun(nextYear, true, "UTC", nowMs))
        assertEquals("2027-01-15 09:05", formatRoutineNextRun(nextYear, false, "UTC", nowMs))

        assertNull(formatRoutineNextRun(null, true, "UTC", nowMs))
        assertNull(formatRoutineNextRun(0L, true, "UTC", nowMs))
        assertNull(formatRoutineNextRun(nowMs - 120_000L, true, "UTC", nowMs))
    }

    @Test
    fun decodesNextRunAtMsFieldFromHostPayload() {
        val json = """
            {"id":"a1","name":"Weekly","triggerType":"cron","cron":"0 4 * * 0","enabled":true,"prompt":"Run","nextRunAtMs":1766777040000,"timeZone":"Asia/Shanghai","unattendedPolicy":"allow-read-only"}
        """.trimIndent()
        val item = Json { ignoreUnknownKeys = true }.decodeFromString<AutomationItem>(json)
        assertEquals(1766777040000L, item.nextRunAtMs)
        assertEquals("Asia/Shanghai", item.timeZone)
        assertEquals("allow-read-only", item.unattendedPolicy)
    }

    @Test
    fun unattendedPolicyHelpersExposeRoleScopedAllowAllAndProvideLabels() {
        assertEquals("ask", normalizeUnattendedPolicy(null))
        assertEquals("ask", normalizeUnattendedPolicy("unknown"))
        assertEquals("allow-read-only", normalizeUnattendedPolicy("allow-read-only"))
        assertEquals("skip", normalizeUnattendedPolicy("SKIP"))
        assertEquals("allow-all", normalizeUnattendedPolicy("allow-all"))

        val memberPolicies = availableUnattendedPolicies(isAdmin = false)
        assertEquals(listOf("ask", "allow-read-only", "skip", "allow-all"), memberPolicies)

        val adminPolicies = availableUnattendedPolicies(isAdmin = true)
        assertEquals(listOf("ask", "allow-read-only", "skip", "allow-all"), adminPolicies)

        assertTrue(unattendedPolicyLabel("allow-all", isZh = true, isAdmin = true).contains("仅管理员"))
        assertTrue(unattendedPolicyDescription("allow-all", isZh = false, isAdmin = true).contains("admin-only"))
        assertTrue(unattendedPolicyLabel("allow-all", isZh = true, isAdmin = false).contains("仅个人与常规工具"))
        assertTrue(unattendedPolicyDescription("allow-all", isZh = false, isAdmin = false).contains("admin-shared connectors"))
        assertTrue(unattendedPolicyRiskWarning(isAdmin = false, isZh = true).contains("管理员共享连接器"))
        assertTrue(unattendedPolicyDescription("allow-read-only", isZh = true).contains("只读"))
    }
}
