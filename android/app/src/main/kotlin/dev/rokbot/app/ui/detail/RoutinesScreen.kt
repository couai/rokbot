package dev.rokbot.app.ui.detail

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Bolt
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.OpenInFull
import androidx.compose.material.icons.rounded.Public
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.TouchApp
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.AutomationItem
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.nativeapp.Storage
import dev.rokbot.app.ui.components.*
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import java.time.Instant
import java.time.ZoneId
import java.util.Locale
import java.util.TimeZone

private data class CronPreset(
    val cron: String,
    val labelZh: String,
    val labelEn: String
)

private val ROUTINE_CRON_PRESETS: List<CronPreset> = listOf(
    CronPreset("0 9 * * *", "每天", "Daily"),
    CronPreset("0 9 * * 1-5", "工作日", "Weekdays"),
    CronPreset("0 9 * * 1", "每周", "Weekly"),
    CronPreset("0 * * * *", "每小时", "Hourly")
)

private val WEEKDAY_ZH_NAMES = listOf("日", "一", "二", "三", "四", "五", "六")
private val WEEKDAY_EN_SHORT = listOf("Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat")
private val WEEKDAY_EN_PLURAL = listOf(
    "Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"
)
private val WEEKDAY_DISPLAY_ORDER = listOf(1, 2, 3, 4, 5, 6, 0)
private val MONTH_EN_SHORT = listOf(
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"
)

private data class ParsedCronKt(
    val minuteRaw: String,
    val hourRaw: String,
    val domRaw: String,
    val monthRaw: String,
    val dowRaw: String,
    val minutes: List<Int>,
    val hours: List<Int>,
    val dom: List<Int>,
    val months: List<Int>,
    val dow: List<Int>
)

internal data class RoutineVisualCronState(
    val frequency: String = "daily",
    val hour: Int = 9,
    val minute: Int = 0,
    val weekdays: Set<Int> = setOf(1),
    val dayOfMonth: Int = 1,
    val intervalUnit: String = "minute",
    val intervalValue: Int = 15,
    val customCron: String = ""
)

private fun pad2Kt(n: Int): String = n.coerceAtLeast(0).toString().padStart(2, '0')

private fun parseCronFieldKt(field: String, min: Int, max: Int, normalizeSevenToZero: Boolean = false): Set<Int>? {
    val out = mutableSetOf<Int>()
    for (part in field.split(',')) {
        val trimmed = part.trim()
        if (trimmed.isEmpty()) return null
        val slash = trimmed.split('/')
        if (slash.size > 2) return null
        val rangePart = slash[0]
        val stepPart = slash.getOrNull(1)
        if (stepPart != null && stepPart.trim().isEmpty()) return null
        val step = if (stepPart != null) {
            val parsed = stepPart.trim().toIntOrNull() ?: return null
            parsed
        } else {
            1
        }
        if (step <= 0) return null

        var start = min
        var end = max
        if (rangePart != "*") {
            if (rangePart.contains('-')) {
                val bounds = rangePart.split('-')
                if (bounds.size != 2) return null
                val a = bounds[0].trim().toIntOrNull() ?: return null
                val b = bounds[1].trim().toIntOrNull() ?: return null
                if (a < min || b > max || a > b) return null
                start = a
                end = b
            } else {
                val n = rangePart.trim().toIntOrNull() ?: return null
                if (n < min || n > max) return null
                start = n
                end = if (stepPart != null) max else n
            }
        }
        var v = start
        while (v <= end) {
            out.add(if (normalizeSevenToZero && v == 7) 0 else v)
            v += step
        }
    }
    return if (out.isEmpty()) null else out
}

internal fun normalizeCronMacroKt(expr: String): String {
    val trimmed = expr.trim()
    if (trimmed.isEmpty()) return trimmed
    if (trimmed.startsWith("@")) {
        val lower = trimmed.lowercase(Locale.US).replace(Regex("\\s+"), " ")
        when (lower) {
            "@hourly" -> return "0 * * * *"
            "@daily", "@midnight" -> return "0 0 * * *"
            "@weekly" -> return "0 0 * * 0"
            "@monthly" -> return "0 0 1 * *"
            "@yearly", "@annually" -> return "0 0 1 1 *"
        }
        val every = Regex("^@every\\s+(\\d+)\\s*([mh])$").find(lower)
        if (every != null) {
            val n = every.groupValues[1].toIntOrNull()
            val unit = every.groupValues[2]
            if (n != null && unit == "m" && n in 1..59) return "*/$n * * * *"
            if (n != null && unit == "h" && n in 1..23) return "0 */$n * * *"
        }
        return trimmed
    }
    val fields = trimmed.split(Regex("\\s+"))
    if (fields.size != 5) return trimmed
    val dow = fields[4].split(',').joinToString(",") { token ->
        val t = token.trim()
        if (t == "7") "0" else t
    }
    return "${fields[0]} ${fields[1]} ${fields[2]} ${fields[3]} $dow"
}

internal fun isValidCronKt(expr: String): Boolean {
    val fields = normalizeCronMacroKt(expr).split(Regex("\\s+"))
    if (fields.size != 5) return false
    return parseCronFieldKt(fields[0], 0, 59) != null &&
        parseCronFieldKt(fields[1], 0, 23) != null &&
        parseCronFieldKt(fields[2], 1, 31) != null &&
        parseCronFieldKt(fields[3], 1, 12) != null &&
        parseCronFieldKt(fields[4], 0, 7, normalizeSevenToZero = true) != null
}

private fun parseCronKt(expr: String): ParsedCronKt? {
    val fields = normalizeCronMacroKt(expr).split(Regex("\\s+"))
    if (fields.size != 5) return null
    val minuteSet = parseCronFieldKt(fields[0], 0, 59) ?: return null
    val hourSet = parseCronFieldKt(fields[1], 0, 23) ?: return null
    val domSet = parseCronFieldKt(fields[2], 1, 31) ?: return null
    val monthSet = parseCronFieldKt(fields[3], 1, 12) ?: return null
    val dowSet = parseCronFieldKt(fields[4], 0, 7, normalizeSevenToZero = true) ?: return null
    return ParsedCronKt(
        minuteRaw = fields[0],
        hourRaw = fields[1],
        domRaw = fields[2],
        monthRaw = fields[3],
        dowRaw = fields[4],
        minutes = minuteSet.sorted(),
        hours = hourSet.sorted(),
        dom = domSet.sorted(),
        months = monthSet.sorted(),
        dow = dowSet.sorted()
    )
}

private fun isWildcardKt(raw: String): Boolean = raw == "*"

private fun isStarStepKt(raw: String): Int? {
    val match = Regex("^\\*/\\s*(\\d+)$").matchEntire(raw) ?: return null
    return match.groupValues[1].toIntOrNull()?.takeIf { it > 0 }
}

private fun isSingleNumberKt(raw: String): Int? =
    if (Regex("^\\d+$").matches(raw)) raw.toIntOrNull() else null

private fun isNumberListKt(raw: String): Boolean = Regex("^\\d+(,\\d+)*$").matches(raw)

private fun parseRangeKt(raw: String): Pair<Int, Int>? {
    val match = Regex("^(\\d+)-(\\d+)$").matchEntire(raw) ?: return null
    val a = match.groupValues[1].toIntOrNull() ?: return null
    val b = match.groupValues[2].toIntOrNull() ?: return null
    return if (a <= b) a to b else null
}

private fun buildTimesKt(hours: List<Int>, minutes: List<Int>): List<String> {
    val out = mutableListOf<String>()
    for (h in hours) {
        for (m in minutes) {
            out.add("${pad2Kt(h)}:${pad2Kt(m)}")
        }
    }
    return out
}

private fun weekdaysZhPrefixKt(dow: List<Int>): String {
    val ordered = WEEKDAY_DISPLAY_ORDER.filter { dow.contains(it) }
    return "每周" + ordered.joinToString("、") { WEEKDAY_ZH_NAMES[it] }
}

private fun weekdaysEnPrefixKt(dow: List<Int>): String {
    if (dow.size == 1) return WEEKDAY_EN_PLURAL[dow[0]]
    val ordered = WEEKDAY_DISPLAY_ORDER.filter { dow.contains(it) }
    return ordered.joinToString(", ") { WEEKDAY_EN_SHORT[it] }
}

private fun describeDayPrefixKt(parsed: ParsedCronKt, isZh: Boolean): String? {
    if (!isWildcardKt(parsed.monthRaw)) return null
    if (isWildcardKt(parsed.domRaw) && isWildcardKt(parsed.dowRaw)) {
        return if (isZh) "每天" else "Daily"
    }
    if (isWildcardKt(parsed.domRaw) && !isWildcardKt(parsed.dowRaw)) {
        if (parsed.dow == listOf(1, 2, 3, 4, 5)) return if (isZh) "工作日" else "Weekdays"
        if (parsed.dow == listOf(0, 6)) return if (isZh) "周末" else "Weekends"
        return if (isZh) weekdaysZhPrefixKt(parsed.dow) else weekdaysEnPrefixKt(parsed.dow)
    }
    if (!isWildcardKt(parsed.domRaw) && isWildcardKt(parsed.dowRaw)) {
        return if (parsed.dom.size == 1) {
            if (isZh) "每月 ${parsed.dom[0]} 日" else "Day ${parsed.dom[0]} monthly"
        } else {
            if (isZh) "每月 ${parsed.dom.joinToString("、")} 日" else "Days ${parsed.dom.joinToString(", ")} monthly"
        }
    }
    return null
}

internal fun describeRoutineCron(cron: String, isZh: Boolean): String {
    val raw = cron.trim()
    if (raw.isEmpty()) return raw
    val parsed = parseCronKt(raw) ?: return raw

    val allWildcard = isWildcardKt(parsed.minuteRaw) && isWildcardKt(parsed.hourRaw) &&
        isWildcardKt(parsed.domRaw) && isWildcardKt(parsed.monthRaw) && isWildcardKt(parsed.dowRaw)
    if (allWildcard) return if (isZh) "每分钟" else "Every minute"

    val domMonthDowAllWildcard = isWildcardKt(parsed.domRaw) &&
        isWildcardKt(parsed.monthRaw) && isWildcardKt(parsed.dowRaw)

    val minuteStep = isStarStepKt(parsed.minuteRaw)
    if (minuteStep != null && isWildcardKt(parsed.hourRaw) && domMonthDowAllWildcard) {
        if (minuteStep == 1) return if (isZh) "每分钟" else "Every minute"
        return if (isZh) "每 $minuteStep 分钟" else "Every $minuteStep minutes"
    }

    val hourStep = isStarStepKt(parsed.hourRaw)
    if (hourStep != null && domMonthDowAllWildcard) {
        val minuteSingle = isSingleNumberKt(parsed.minuteRaw)
        if (minuteSingle != null && isNumberListKt(parsed.minuteRaw)) {
            if (hourStep == 1) {
                if (minuteSingle == 0) return if (isZh) "每小时" else "Every hour"
                return if (isZh) "每小时第 ${pad2Kt(minuteSingle)} 分" else "Hourly at :${pad2Kt(minuteSingle)}"
            }
            if (minuteSingle == 0) return if (isZh) "每 $hourStep 小时" else "Every $hourStep hours"
            return if (isZh) "每 $hourStep 小时（:${pad2Kt(minuteSingle)}）" else "Every $hourStep hours at :${pad2Kt(minuteSingle)}"
        }
    }

    if (isWildcardKt(parsed.hourRaw) && domMonthDowAllWildcard && isNumberListKt(parsed.minuteRaw)) {
        val times = parsed.minutes.map { pad2Kt(it) }
        if (parsed.minutes.size == 1 && parsed.minutes[0] == 0) {
            return if (isZh) "每小时" else "Every hour"
        }
        return if (isZh) "每小时第 ${times.joinToString("、")} 分" else "Hourly at :${times.joinToString(", ")}"
    }

    if (minuteStep != null) {
        val hourRange = parseRangeKt(parsed.hourRaw)
        if (hourRange != null) {
            val prefix = describeDayPrefixKt(parsed, isZh)
            if (prefix != null) {
                val rangeText = "${pad2Kt(hourRange.first)}:00–${pad2Kt(hourRange.second)}:59"
                return if (isZh) {
                    val intervalText = if (minuteStep == 1) "每分钟" else "每 $minuteStep 分钟"
                    "$prefix $rangeText $intervalText"
                } else {
                    val intervalText = if (minuteStep == 1) "every minute" else "every $minuteStep min"
                    "$prefix, $rangeText $intervalText"
                }
            }
        }
    }

    val minutePlain = isNumberListKt(parsed.minuteRaw)
    val hourPlain = isNumberListKt(parsed.hourRaw)
    if (minutePlain && hourPlain && parsed.months.isNotEmpty()) {
        val times = buildTimesKt(parsed.hours, parsed.minutes)
        if (domMonthDowAllWildcard) {
            return if (isZh) "每天 ${times.joinToString("、")}" else "Daily at ${times.joinToString(", ")}"
        }
        if (isWildcardKt(parsed.domRaw) && isWildcardKt(parsed.monthRaw) && !isWildcardKt(parsed.dowRaw)) {
            if (parsed.dow == listOf(1, 2, 3, 4, 5)) {
                return if (isZh) "工作日 ${times.joinToString("、")}" else "Weekdays at ${times.joinToString(", ")}"
            }
            if (parsed.dow == listOf(0, 6)) {
                return if (isZh) "周末 ${times.joinToString("、")}" else "Weekends at ${times.joinToString(", ")}"
            }
            return if (isZh) {
                "${weekdaysZhPrefixKt(parsed.dow)} ${times.joinToString("、")}"
            } else {
                "${weekdaysEnPrefixKt(parsed.dow)} at ${times.joinToString(", ")}"
            }
        }
        if (!isWildcardKt(parsed.domRaw) && isWildcardKt(parsed.monthRaw) && isWildcardKt(parsed.dowRaw)) {
            if (parsed.dom.size == 1) {
                return if (isZh) {
                    "每月 ${parsed.dom[0]} 日 ${times.joinToString("、")}"
                } else {
                    "Monthly on day ${parsed.dom[0]} at ${times.joinToString(", ")}"
                }
            }
            return if (isZh) {
                "每月 ${parsed.dom.joinToString("、")} 日 ${times.joinToString("、")}"
            } else {
                "Monthly on days ${parsed.dom.joinToString(", ")} at ${times.joinToString(", ")}"
            }
        }
        if (!isWildcardKt(parsed.domRaw) && !isWildcardKt(parsed.monthRaw) && isWildcardKt(parsed.dowRaw)) {
            if (parsed.months.size == 1 && parsed.dom.size == 1) {
                val month = parsed.months[0]
                val day = parsed.dom[0]
                return if (isZh) {
                    "每年 $month 月 $day 日 ${times.joinToString("、")}"
                } else {
                    "Yearly on ${MONTH_EN_SHORT[month - 1]} $day at ${times.joinToString(", ")}"
                }
            }
        }
    }
    return raw
}

internal fun parseRoutineCronVisual(cron: String): RoutineVisualCronState {
    val raw = cron.trim()
    val fallback = RoutineVisualCronState(frequency = "custom", customCron = raw)
    if (raw.isEmpty()) return fallback
    val parsed = parseCronKt(raw) ?: return fallback
    val domMonthDowAllWildcard = isWildcardKt(parsed.domRaw) &&
        isWildcardKt(parsed.monthRaw) && isWildcardKt(parsed.dowRaw)

    if (isWildcardKt(parsed.minuteRaw) && isWildcardKt(parsed.hourRaw) && domMonthDowAllWildcard) {
        return fallback.copy(
            frequency = "interval",
            intervalUnit = "minute",
            intervalValue = 1,
            hour = 0,
            minute = 0,
            customCron = raw
        )
    }

    val minuteStep = isStarStepKt(parsed.minuteRaw)
    if (minuteStep != null && minuteStep > 0 && isWildcardKt(parsed.hourRaw) && domMonthDowAllWildcard) {
        return fallback.copy(
            frequency = "interval",
            intervalUnit = "minute",
            intervalValue = minuteStep.coerceIn(1, 59),
            hour = 0,
            minute = 0,
            customCron = raw
        )
    }

    if (isNumberListKt(parsed.minuteRaw) && parsed.minutes.size == 1 &&
        isWildcardKt(parsed.hourRaw) && domMonthDowAllWildcard
    ) {
        return fallback.copy(
            frequency = "hourly",
            minute = parsed.minutes[0],
            hour = 9,
            customCron = raw
        )
    }

    val hourStep = isStarStepKt(parsed.hourRaw)
    if (hourStep != null && hourStep > 0 && isNumberListKt(parsed.minuteRaw) &&
        parsed.minutes.size == 1 && domMonthDowAllWildcard
    ) {
        val minute = parsed.minutes[0]
        if (hourStep == 1) {
            return fallback.copy(frequency = "hourly", minute = minute, hour = 9, customCron = raw)
        }
        return fallback.copy(
            frequency = "interval",
            intervalUnit = "hour",
            intervalValue = hourStep.coerceIn(1, 23),
            minute = minute,
            hour = 9,
            customCron = raw
        )
    }

    if (isNumberListKt(parsed.minuteRaw) && parsed.minutes.size == 1 &&
        isNumberListKt(parsed.hourRaw) && parsed.hours.size == 1
    ) {
        val minute = parsed.minutes[0]
        val hour = parsed.hours[0]
        if (domMonthDowAllWildcard) {
            return fallback.copy(frequency = "daily", hour = hour, minute = minute, customCron = raw)
        }
        if (isWildcardKt(parsed.domRaw) && isWildcardKt(parsed.monthRaw) && !isWildcardKt(parsed.dowRaw)) {
            if (parsed.dow == listOf(1, 2, 3, 4, 5)) {
                return fallback.copy(
                    frequency = "weekdays",
                    hour = hour,
                    minute = minute,
                    weekdays = setOf(1, 2, 3, 4, 5),
                    customCron = raw
                )
            }
            val selectedDays = parsed.dow.filter { it in 0..6 }.toSet()
            if (selectedDays.isNotEmpty()) {
                return fallback.copy(
                    frequency = "weekly",
                    hour = hour,
                    minute = minute,
                    weekdays = selectedDays,
                    customCron = raw
                )
            }
        }
        if (!isWildcardKt(parsed.domRaw) && parsed.dom.size == 1 &&
            isWildcardKt(parsed.monthRaw) && isWildcardKt(parsed.dowRaw)
        ) {
            return fallback.copy(
                frequency = "monthly",
                hour = hour,
                minute = minute,
                dayOfMonth = parsed.dom[0],
                customCron = raw
            )
        }
    }
    return fallback
}

internal fun buildVisualCronFromState(state: RoutineVisualCronState): String {
    val hour = state.hour.coerceIn(0, 23)
    val minute = state.minute.coerceIn(0, 59)
    return when (state.frequency) {
        "hourly" -> "$minute * * * *"
        "daily" -> "$minute $hour * * *"
        "weekdays" -> "$minute $hour * * 1-5"
        "weekly" -> {
            val days = state.weekdays.filter { it in 0..6 }.distinct().sorted()
            val dowField = if (days.isEmpty()) "1" else days.joinToString(",")
            "$minute $hour * * $dowField"
        }
        "monthly" -> "$minute $hour ${state.dayOfMonth.coerceIn(1, 31)} * *"
        "interval" -> {
            if (state.intervalUnit == "hour") {
                val value = state.intervalValue.coerceIn(1, 23)
                if (value == 1) "$minute * * * *" else "$minute */$value * * *"
            } else {
                val value = state.intervalValue.coerceIn(1, 59)
                if (value == 1) "* * * * *" else "*/$value * * * *"
            }
        }
        "custom" -> state.customCron.trim()
        else -> "$minute $hour * * *"
    }
}

internal fun isValidRoutineCron(expr: String): Boolean = isValidCronKt(expr)

internal fun formatRoutineNextRun(
    nextRunAtMs: Long?,
    isZh: Boolean,
    timeZoneId: String? = null,
    nowMs: Long = System.currentTimeMillis()
): String? {
    if (nextRunAtMs == null || nextRunAtMs <= 0L || nextRunAtMs < nowMs - 60_000L) return null
    val zone = runCatching {
        if (!timeZoneId.isNullOrBlank()) ZoneId.of(timeZoneId.trim()) else ZoneId.systemDefault()
    }.getOrElse { ZoneId.systemDefault() }
    val target = Instant.ofEpochMilli(nextRunAtMs).atZone(zone)
    val now = Instant.ofEpochMilli(nowMs).atZone(zone)
    val diffDays = java.time.temporal.ChronoUnit.DAYS.between(now.toLocalDate(), target.toLocalDate())
    val hhmm = "${pad2Kt(target.hour)}:${pad2Kt(target.minute)}"
    val dow = target.dayOfWeek.value % 7
    return when {
        diffDays <= 0L -> if (isZh) "今天 $hhmm" else "Today $hhmm"
        diffDays == 1L -> if (isZh) "明天 $hhmm" else "Tomorrow $hhmm"
        diffDays in 2L..6L -> if (isZh) "周${WEEKDAY_ZH_NAMES[dow]} $hhmm" else "${WEEKDAY_EN_SHORT[dow]} $hhmm"
        target.year == now.year -> if (isZh) {
            "${target.monthValue}月${target.dayOfMonth}日 $hhmm"
        } else {
            "${MONTH_EN_SHORT[target.monthValue - 1]} ${target.dayOfMonth}, $hhmm"
        }
        else -> if (isZh) {
            "${target.year}年${target.monthValue}月${target.dayOfMonth}日 $hhmm"
        } else {
            "${target.year}-${pad2Kt(target.monthValue)}-${pad2Kt(target.dayOfMonth)} $hhmm"
        }
    }
}

internal fun formatRoutineNextRunFull(
    nextRunAtMs: Long?,
    isZh: Boolean,
    timeZoneId: String? = null,
    nowMs: Long = System.currentTimeMillis()
): String? {
    if (nextRunAtMs == null || nextRunAtMs <= 0L || nextRunAtMs < nowMs - 60_000L) return null
    val zone = runCatching {
        if (!timeZoneId.isNullOrBlank()) ZoneId.of(timeZoneId.trim()) else ZoneId.systemDefault()
    }.getOrElse { ZoneId.systemDefault() }
    val target = Instant.ofEpochMilli(nextRunAtMs).atZone(zone)
    val now = Instant.ofEpochMilli(nowMs).atZone(zone)
    val hhmm = "${pad2Kt(target.hour)}:${pad2Kt(target.minute)}"
    val dow = target.dayOfWeek.value % 7
    val sameYear = target.year == now.year
    return if (isZh) {
        val datePart = if (sameYear) {
            "${target.monthValue}月${target.dayOfMonth}日"
        } else {
            "${target.year}年${target.monthValue}月${target.dayOfMonth}日"
        }
        "$datePart 周${WEEKDAY_ZH_NAMES[dow]} $hhmm"
    } else {
        val monthDay = "${MONTH_EN_SHORT[target.monthValue - 1]} ${target.dayOfMonth}"
        val datePart = if (sameYear) monthDay else "$monthDay ${target.year}"
        "${WEEKDAY_EN_SHORT[dow]}, $datePart, $hhmm"
    }
}

internal fun buildAbsoluteWebhookUrl(gatewayUrl: String?, pathOrUrl: String): String {
    val clean = pathOrUrl.trim()
    if (clean.startsWith("http://") || clean.startsWith("https://")) return clean
    val base = gatewayUrl?.trim()?.trimEnd('/').orEmpty()
    if (base.isEmpty()) return clean
    val rel = if (clean.startsWith("/")) clean else "/$clean"
    return "$base$rel"
}

/**
 * Serializes per-routine optimistic enabled/paused toggle mutations behind a [Mutex] so rapid
 * double-taps cannot interleave out-of-order network responses or lose the user's latest intent.
 */
internal class RoutineToggleQueue {
    private val mutex = Mutex()

    suspend fun enqueue(
        routineId: String,
        targetEnabled: Boolean,
        onOptimistic: (String, Boolean) -> Unit,
        remoteCall: suspend (String, Boolean) -> Unit,
        onSuccess: suspend (String, Boolean) -> Unit = { _, _ -> },
        onFailure: suspend (String, Boolean, Throwable) -> Unit = { _, _, _ -> }
    ) {
        onOptimistic(routineId, targetEnabled)
        mutex.withLock {
            runCatching { remoteCall(routineId, targetEnabled) }
                .onSuccess { onSuccess(routineId, targetEnabled) }
                .onFailure { err -> onFailure(routineId, targetEnabled, err) }
        }
    }
}

internal val ROUTINE_EVENT_TYPES = listOf(
    "message.received" to ("收到新消息" to "Message received"),
    "task.completed" to ("任务完成" to "Task completed"),
    "tool.error" to ("工具执行失败" to "Tool error"),
    "file.uploaded" to ("上传文件" to "File uploaded")
)

internal val COMMON_TIME_ZONES = listOf(
    "UTC",
    "America/Los_Angeles",
    "America/New_York",
    "Europe/London",
    "Europe/Berlin",
    "Asia/Shanghai",
    "Asia/Tokyo",
    "Asia/Singapore"
)

internal fun buildVisualCron(freq: String, hour: Int, minute: Int, weekday: Int): String {
    val h = hour.coerceIn(0, 23)
    val m = minute.coerceIn(0, 59)
    val wd = weekday.coerceIn(0, 6)
    return when (freq) {
        "hourly" -> "$m * * * *"
        "weekdays" -> "$m $h * * 1-5"
        "weekly" -> "$m $h * * $wd"
        else -> "$m $h * * *"
    }
}

internal fun detectRoutineTzMismatch(automations: List<AutomationItem>, deviceTz: String = TimeZone.getDefault().id): AutomationItem? =
    automations.firstOrNull {
        it.triggerType.equals("cron", ignoreCase = true) &&
            !it.timeZone.isNullOrBlank() &&
            !it.timeZone.equals(deviceTz, ignoreCase = true)
    }

internal fun describeRoutineTrigger(item: AutomationItem, isZh: Boolean): String =
    when (item.triggerType.lowercase(Locale.US)) {
        "webhook" -> if (isZh) "当 Webhook 被触发时" else "When webhook is triggered"
        "event" -> item.triggerDescription?.takeIf { it.isNotBlank() }
            ?: if (isZh) "当事件触发时" else "When event occurs"
        "manual" -> if (isZh) "仅手动触发" else "Manual trigger"
        else -> describeRoutineCron(item.cron, isZh)
    }

internal fun normalizeUnattendedPolicy(raw: String?): String =
    when (raw?.trim()?.lowercase(Locale.US)) {
        "allow-read-only", "allow-all", "skip" -> raw.trim().lowercase(Locale.US)
        else -> "ask"
    }

internal fun availableUnattendedPolicies(@Suppress("UNUSED_PARAMETER") isAdmin: Boolean): List<String> =
    listOf("ask", "allow-read-only", "skip", "allow-all")

internal fun unattendedPolicyLabel(policy: String, isZh: Boolean, isAdmin: Boolean = true): String =
    when (normalizeUnattendedPolicy(policy)) {
        "allow-read-only" -> if (isZh) "allow-read-only — 仅放行只读" else "allow-read-only — Auto-allow read-only"
        "skip" -> if (isZh) "skip — 自动跳过" else "skip — Skip gated actions"
        "allow-all" -> if (isAdmin) {
            if (isZh) "allow-all — 全部放行（仅管理员）" else "allow-all — Allow all (admin only)"
        } else {
            if (isZh) "allow-all — 自动放行（仅个人与常规工具）" else "allow-all — Auto-allow (personal & standard tools)"
        }
        else -> if (isZh) "ask — 弹出审批卡" else "ask — Prompt for approval"
    }

internal fun unattendedPolicyShortLabel(policy: String, isZh: Boolean, isAdmin: Boolean = true): String =
    when (normalizeUnattendedPolicy(policy)) {
        "allow-read-only" -> if (isZh) "仅放行只读" else "Read-only"
        "skip" -> if (isZh) "自动跳过" else "Skip"
        "allow-all" -> if (isAdmin) {
            if (isZh) "全部放行" else "Allow all"
        } else {
            if (isZh) "自动放行（个人）" else "Auto-allow (personal)"
        }
        else -> if (isZh) "弹出审批" else "Ask"
    }

internal fun unattendedPolicyDescription(policy: String, isZh: Boolean, isAdmin: Boolean = true): String =
    when (normalizeUnattendedPolicy(policy)) {
        "allow-read-only" -> if (isZh) {
            "自动放行只读工具与安全只读命令，写入或高风险操作仍需审批。"
        } else {
            "Auto-allows verified read-only tools/commands; mutating actions still require approval."
        }
        "skip" -> if (isZh) {
            "遇到需要审批的操作时直接跳过，不阻塞任务执行。"
        } else {
            "Skips any approval-gated action immediately without blocking."
        }
        "allow-all" -> if (isAdmin) {
            if (isZh) {
                "自动放行全部运行时审批（仅管理员可配置，仍受全局拦截与角色禁用策略约束）。"
            } else {
                "Auto-allows all runtime approval prompts (admin-only; global block & role deny policies still apply)."
            }
        } else {
            if (isZh) {
                "自动放行你个人的非特权连接器/MCP 与常规内置工具；Bot 电脑/桌面自动化（box_*/await_shell/send_file/computer_*/cua_*/acp_*/oasis_*）、管理员共享连接器、Host 级插件写操作及角色禁用工具仍需审批。"
            } else {
                "Auto-allows your personal non-privileged connectors/MCP and standard built-in tools; Bot computer/desktop automation (box_*, await_shell, send_file, computer_*, cua_*, acp_*, oasis_*), admin-shared connectors, Host plugin write actions, and role-denied tools still require approval."
            }
        }
        else -> if (isZh) {
            "遇到需审批操作时弹出审批卡等待人工确认（超时将安全跳过）。"
        } else {
            "Prompts with an approval card for gated actions (expires safely if unattended)."
        }
    }

internal fun unattendedPolicyRiskWarning(isAdmin: Boolean, isZh: Boolean): String =
    if (isAdmin) {
        if (isZh) {
            "高危选项：allow-all 会在无人值守期间自动放行全部需审批的工具与命令，请仅在可信任务中开启（不放开角色禁用工具如 message_agent）。"
        } else {
            "High risk: allow-all auto-approves all gated tools and commands during unattended runs. Enable only for trusted routines (role-denied tools like message_agent remain blocked)."
        }
    } else {
        if (isZh) {
            "提示：无人值守期间将自动放行你个人的非特权连接器/MCP 与常规内置工具。以下排除项仍需人工审批（不会自动放行）：Bot 电脑/沙盒/桌面自动化（box_*、await_shell、send_file、computer_*、cua_*、acp_*、oasis_*）、管理员共享连接器、Host 级全局插件写操作，以及角色禁用工具（如 message_agent）。"
        } else {
            "Note: Your personal non-privileged connectors/MCP and standard built-in tools will run without manual approval during unattended runs. Exclusions still requiring approval: Bot computer/sandbox/desktop automation (box_*, await_shell, send_file, computer_*, cua_*, acp_*, oasis_*), admin-shared connectors, Host global plugin write actions, and role-denied tools (e.g. message_agent)."
        }
    }

@OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)
@Composable
fun AutomationScreen(
    agentId: String,
    gatewayUrl: String?,
    repository: ChatRepository,
    onBack: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    var automations by remember(agentId) { mutableStateOf<List<AutomationItem>>(emptyList()) }
    var loading by remember(agentId) { mutableStateOf(true) }

    LaunchedEffect(agentId) {
        loading = true
        automations = runCatching { repository.api.getAgentAutomations(agentId) }.getOrDefault(emptyList())
        loading = false
    }

    Scaffold(
        containerColor = if (colors.isDark) colors.bgPaper else colors.bgSidebar,
        topBar = {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .statusBarsPadding()
                    .padding(horizontal = 16.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                CircleIconButton(
                    icon = Icons.AutoMirrored.Rounded.ArrowBack,
                    contentDescription = tr("返回", "Back"),
                    onClick = onBack
                )
                Spacer(Modifier.width(12.dp))
                Text(
                    text = tr("例行任务与自动化", "Routines & Automations"),
                    color = colors.textPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
            }
        }
    ) { innerPadding ->
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(innerPadding)
        ) {
            if (loading) {
                CircularProgressIndicator(modifier = Modifier.align(Alignment.Center))
            } else {
                RoutinesCrudContent(
                    agentId = agentId,
                    gatewayUrl = gatewayUrl,
                    automations = automations,
                    repository = repository,
                    onAutomationsChanged = { automations = it },
                    fillFullScreen = true,
                    onDismiss = onBack
                )
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)
@Composable
internal fun RoutinesCrudSheet(
    agentId: String,
    gatewayUrl: String?,
    automations: List<AutomationItem>,
    repository: ChatRepository,
    onAutomationsChanged: (List<AutomationItem>) -> Unit,
    onOpenFullScreen: (() -> Unit)? = null,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
    ) {
        RoutinesCrudContent(
            agentId = agentId,
            gatewayUrl = gatewayUrl,
            automations = automations,
            repository = repository,
            onAutomationsChanged = onAutomationsChanged,
            fillFullScreen = false,
            onOpenFullScreen = onOpenFullScreen,
            onDismiss = onDismiss
        )
    }
}

@OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)
@Composable
private fun RoutinesCrudContent(
    agentId: String,
    gatewayUrl: String?,
    automations: List<AutomationItem>,
    repository: ChatRepository,
    onAutomationsChanged: (List<AutomationItem>) -> Unit,
    fillFullScreen: Boolean,
    onOpenFullScreen: (() -> Unit)? = null,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val appState by repository.homeState.collectAsState()
    val accountRole = remember(appState.profile.role, appState.isPaired) {
        appState.profile.role?.takeIf { it.isNotBlank() } ?: Storage.getAccountRole(context).orEmpty()
    }
    val isAdmin = accountRole.equals("admin", ignoreCase = true)
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val toggleQueue = remember(agentId) { RoutineToggleQueue() }

    var detailRoutineId by remember { mutableStateOf<String?>(null) }
    var fallbackDetailRoutine by remember { mutableStateOf<AutomationItem?>(null) }
    var editing by remember { mutableStateOf<AutomationItem?>(null) }
    var creating by remember { mutableStateOf(false) }
    var pendingDelete by remember { mutableStateOf<AutomationItem?>(null) }
    var saving by remember { mutableStateOf(false) }

    // Optimistic toggle map + in-flight loading state per routine action
    val optimisticEnabled = remember { mutableStateMapOf<String, Boolean>() }
    val pendingToggleCount = remember { mutableStateMapOf<String, Int>() }
    var runningIds by remember { mutableStateOf<Set<String>>(emptySet()) }
    var deletingIds by remember { mutableStateOf<Set<String>>(emptySet()) }
    var testRunBannerById by remember { mutableStateOf<Map<String, RoutineTestRunStatus>>(emptyMap()) }
    var runHistoryRefreshKey by remember { mutableIntStateOf(0) }

    fun ok(zh: String, en: String) {
        haptics.confirm()
        context.detailToast(if (isZh) zh else en)
    }

    fun fail(err: Throwable?, zh: String, en: String) {
        haptics.reject()
        val detail = err?.detailMessage("")?.takeIf { it.isNotBlank() }
        val prefix = if (isZh) zh else en
        context.detailToast(if (detail != null) "$prefix: $detail" else prefix, long = true)
    }

    fun copyToClipboard(label: String, value: String) {
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        cm?.setPrimaryClip(ClipData.newPlainText(label, value))
        haptics.confirm()
    }

    suspend fun refresh(fallback: List<AutomationItem>) {
        val next = runCatching { repository.api.getAgentAutomations(agentId) }.getOrDefault(fallback)
        onAutomationsChanged(next)
        detailRoutineId?.let { id ->
            next.find { it.id == id }?.let { fallbackDetailRoutine = it }
        }
    }

    fun submitToggle(item: AutomationItem, targetEnabled: Boolean) {
        val previousConfirmed = item.enabled
        haptics.tick()
        pendingToggleCount[item.id] = (pendingToggleCount[item.id] ?: 0) + 1
        scope.launch {
            toggleQueue.enqueue(
                routineId = item.id,
                targetEnabled = targetEnabled,
                onOptimistic = { id, enabled ->
                    optimisticEnabled[id] = enabled
                    if (detailRoutineId == id) {
                        fallbackDetailRoutine = (fallbackDetailRoutine ?: item).copy(enabled = enabled)
                    }
                    onAutomationsChanged(
                        automations.map { if (it.id == id) it.copy(enabled = enabled) else it }
                    )
                },
                remoteCall = { id, enabled ->
                    repository.api.setAgentAutomationEnabled(agentId, id, enabled)
                },
                onSuccess = { id, enabled ->
                    val remaining = ((pendingToggleCount[id] ?: 1) - 1).coerceAtLeast(0)
                    pendingToggleCount[id] = remaining
                    if (remaining == 0) {
                        optimisticEnabled.remove(id)
                        refresh(automations)
                        if (enabled) ok("已启用「${item.name}」", "Enabled \"${item.name}\"")
                        else ok("已暂停「${item.name}」", "Paused \"${item.name}\"")
                    }
                },
                onFailure = { id, _, err ->
                    val remaining = ((pendingToggleCount[id] ?: 1) - 1).coerceAtLeast(0)
                    pendingToggleCount[id] = remaining
                    if (remaining == 0) {
                        optimisticEnabled.remove(id)
                        onAutomationsChanged(
                            automations.map { if (it.id == id) it.copy(enabled = previousConfirmed) else it }
                        )
                        if (detailRoutineId == id) {
                            fallbackDetailRoutine = (fallbackDetailRoutine ?: item).copy(enabled = previousConfirmed)
                        }
                    }
                    fail(err, "切换失败", "Couldn't update routine")
                }
            )
        }
    }

    val rawActiveDetail = detailRoutineId?.let { id ->
        automations.find { it.id == id } ?: fallbackDetailRoutine?.takeIf { it.id == id }
    }
    val activeDetail = rawActiveDetail?.let { r ->
        val opt = optimisticEnabled[r.id]
        if (opt != null) r.copy(enabled = opt) else r
    }
    val deviceTz = remember { TimeZone.getDefault().id }
    val mismatchExample = remember(automations, deviceTz) { detectRoutineTzMismatch(automations, deviceTz) }

    Box(modifier = Modifier.fillMaxWidth()) {
        if (activeDetail != null) {
            BackHandler {
                detailRoutineId = null
                fallbackDetailRoutine = null
            }
            RoutineDetailScreen(
                agentId = agentId,
                gatewayUrl = gatewayUrl,
                routine = activeDetail,
                repository = repository,
                isToggling = (pendingToggleCount[activeDetail.id] ?: 0) > 0,
                isRunning = activeDetail.id in runningIds,
                isDeleting = activeDetail.id in deletingIds,
                testRunStatus = testRunBannerById[activeDetail.id],
                runHistoryRefreshKey = runHistoryRefreshKey,
                onDismissTestBanner = {
                    testRunBannerById = testRunBannerById - activeDetail.id
                },
                onBack = {
                    detailRoutineId = null
                    fallbackDetailRoutine = null
                },
                onToggleEnabled = { enabled -> submitToggle(activeDetail, enabled) },
                onTestRun = {
                    runningIds = runningIds + activeDetail.id
                    testRunBannerById = testRunBannerById + (
                        activeDetail.id to RoutineTestRunStatus.Running(
                            if (isZh) "正在执行测试运行…" else "Running test…"
                        )
                        )
                    scope.launch {
                        runCatching { repository.api.runAgentAutomationNow(agentId, activeDetail.id) }
                            .onSuccess {
                                haptics.confirm()
                                testRunBannerById = testRunBannerById + (
                                    activeDetail.id to RoutineTestRunStatus.Success(
                                        if (isZh) "已触发执行「${activeDetail.name}」" else "Test run triggered for \"${activeDetail.name}\""
                                    )
                                    )
                                runHistoryRefreshKey += 1
                            }
                            .onFailure { err ->
                                haptics.reject()
                                val detail = err.detailMessage("").takeIf { it.isNotBlank() }
                                testRunBannerById = testRunBannerById + (
                                    activeDetail.id to RoutineTestRunStatus.Error(
                                        if (detail != null) {
                                            if (isZh) "触发失败：$detail" else "Run failed: $detail"
                                        } else {
                                            if (isZh) "触发失败" else "Run failed"
                                        }
                                    )
                                    )
                            }
                        refresh(automations)
                        runningIds = runningIds - activeDetail.id
                    }
                },
                onRerun = {
                    runningIds = runningIds + activeDetail.id
                    scope.launch {
                        runCatching { repository.api.rerunAutomation(activeDetail.id) }
                            .onSuccess {
                                ok("已重新运行「${activeDetail.name}」", "Rerun triggered for \"${activeDetail.name}\"")
                                runHistoryRefreshKey += 1
                            }
                            .onFailure { fail(it, "重新运行失败", "Rerun failed") }
                        refresh(automations)
                        runningIds = runningIds - activeDetail.id
                    }
                },
                onSyncTimeZone = { nextTz ->
                    scope.launch {
                        runCatching { repository.api.updateLocalAutomation(activeDetail.id, timeZone = nextTz) }
                            .onSuccess { updated ->
                                fallbackDetailRoutine = updated
                                refresh(automations)
                                ok("已同步时区为 $nextTz", "Synced time zone to $nextTz")
                            }
                            .onFailure { fail(it, "同步时区失败", "Failed to sync time zone") }
                    }
                },
                onEdit = { editing = activeDetail },
                onDelete = { pendingDelete = activeDetail },
                onCopy = ::copyToClipboard,
                isAdmin = isAdmin,
                fillFullScreen = fillFullScreen
            )
        } else {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .then(if (fillFullScreen) Modifier else Modifier.heightIn(max = 600.dp))
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 16.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.fillMaxWidth()) {
                    Text(
                        text = tr("例行任务", "Routines"),
                        color = colors.textPrimary,
                        fontSize = 18.sp,
                        fontWeight = FontWeight.Bold,
                        modifier = Modifier.weight(1f)
                    )
                    if (!fillFullScreen && onOpenFullScreen != null) {
                        IconButton(onClick = {
                            onDismiss()
                            onOpenFullScreen()
                        }) {
                            Icon(
                                imageVector = Icons.Rounded.OpenInFull,
                                contentDescription = tr("全屏视图", "Full screen"),
                                tint = colors.textSecondary,
                                modifier = Modifier.size(18.dp)
                            )
                        }
                    }
                    Button(
                        onClick = { creating = true },
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText)
                    ) {
                        Icon(Icons.Rounded.Add, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(tr("新建", "Add"))
                    }
                }

                if (mismatchExample != null) {
                    Surface(
                        shape = RoundedCornerShape(12.dp),
                        color = colors.warning.copy(alpha = if (colors.isDark) 0.18f else 0.10f),
                        border = BorderStroke(RokBotSize.border, colors.warning.copy(alpha = 0.35f)),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Icon(Icons.Rounded.Schedule, contentDescription = null, tint = colors.warning, modifier = Modifier.size(17.dp))
                            Text(
                                text = tr(
                                    "部分任务时区与当前设备 ($deviceTz) 不一致，点击详情可校准。",
                                    "Some routines use a different time zone than device ($deviceTz)."
                                ),
                                color = colors.textPrimary,
                                fontSize = 12.sp,
                                modifier = Modifier.weight(1f)
                            )
                        }
                    }
                }

                if (automations.isEmpty()) {
                    Text(
                        tr("暂无例行任务", "No routines configured"),
                        color = colors.textMuted,
                        modifier = Modifier.padding(vertical = 20.dp)
                    )
                } else {
                    automations.forEach { auto ->
                        val effectiveEnabled = optimisticEnabled[auto.id] ?: auto.enabled
                        val isToggling = (pendingToggleCount[auto.id] ?: 0) > 0
                        val isRunning = auto.id in runningIds
                        val isDeleting = auto.id in deletingIds
                        val isRowBusy = isToggling || isRunning || isDeleting
                        val tType = auto.triggerType.lowercase(Locale.US)
                        val scheduleLabel = describeRoutineTrigger(auto, isZh)
                        val nextRunAt = auto.nextRunAtMs ?: auto.nextRunAt
                        val nextRunLabel = if ((tType == "cron" || tType.isBlank()) && effectiveEnabled && nextRunAt != null) {
                            formatRoutineNextRun(nextRunAt, isZh, auto.timeZone)
                        } else {
                            null
                        }
                        val scheduleLine = if (nextRunLabel != null) {
                            "$scheduleLabel · ${if (isZh) "下次" else "Next"} $nextRunLabel"
                        } else {
                            scheduleLabel
                        }
                        val rowIcon = when (tType) {
                            "webhook" -> Icons.Rounded.Public
                            "event" -> Icons.Rounded.Bolt
                            "manual" -> Icons.Rounded.TouchApp
                            else -> Icons.Rounded.Schedule
                        }

                        InsetGroup {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable {
                                        haptics.tick()
                                        fallbackDetailRoutine = auto.copy(enabled = effectiveEnabled)
                                        detailRoutineId = auto.id
                                    }
                                    .padding(horizontal = 16.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically
                            ) {
                                Icon(
                                    imageVector = rowIcon,
                                    contentDescription = null,
                                    tint = if (effectiveEnabled) colors.blueAccent else colors.textMuted,
                                    modifier = Modifier.size(20.dp)
                                )
                                Spacer(Modifier.width(12.dp))
                                Column(modifier = Modifier.weight(1f)) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp)
                                    ) {
                                        Text(
                                            text = auto.name,
                                            color = colors.textPrimary,
                                            fontSize = 15.5.sp,
                                            fontWeight = FontWeight.SemiBold,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f, fill = false)
                                        )
                                        val normPolicy = normalizeUnattendedPolicy(auto.unattendedPolicy)
                                        if (normPolicy != "ask") {
                                            Surface(
                                                shape = RoundedCornerShape(RokBotRadius.pill),
                                                color = if (normPolicy == "allow-all") {
                                                    colors.warning.copy(alpha = if (colors.isDark) 0.22f else 0.14f)
                                                } else {
                                                    colors.bgSurface2
                                                }
                                            ) {
                                                Text(
                                                    text = unattendedPolicyShortLabel(normPolicy, isZh),
                                                    color = if (normPolicy == "allow-all") colors.warning else colors.textSecondary,
                                                    fontSize = 10.sp,
                                                    fontWeight = FontWeight.Medium,
                                                    modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
                                                )
                                            }
                                        }
                                    }
                                    Spacer(Modifier.height(2.dp))
                                    Text(
                                        text = "$scheduleLine · ${auto.prompt}",
                                        color = colors.textSecondary,
                                        fontSize = 12.5.sp,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                }
                                Spacer(Modifier.width(8.dp))
                                // Keep switch enabled during serialized queue writes so rapid double-taps queue cleanly
                                RokBotSwitch(
                                    checked = effectiveEnabled,
                                    enabled = !isRunning && !isDeleting,
                                    onCheckedChange = { enabled -> submitToggle(auto, enabled) }
                                )
                                Spacer(Modifier.width(4.dp))
                                Icon(
                                    imageVector = Icons.Rounded.ChevronRight,
                                    contentDescription = null,
                                    tint = colors.textMuted,
                                    modifier = Modifier.size(18.dp)
                                )
                            }
                            if (isRowBusy) {
                                LinearProgressIndicator(
                                    color = colors.blueAccent,
                                    trackColor = colors.bgSurface2,
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 16.dp)
                                        .height(2.dp)
                                )
                            }
                        }
                    }
                }
                Spacer(Modifier.height(20.dp))
            }
        }
    }

    pendingDelete?.let { target ->
        AlertDialog(
            onDismissRequest = { pendingDelete = null },
            containerColor = colors.bgCard,
            title = { Text(tr("删除例行任务？", "Delete routine?"), color = colors.textPrimary) },
            text = { Text(tr("将删除「${target.name}」。", "\"${target.name}\" will be removed."), color = colors.textSecondary) },
            confirmButton = {
                TextButton(onClick = {
                    pendingDelete = null
                    deletingIds = deletingIds + target.id
                    scope.launch {
                        runCatching { repository.api.deleteAgentAutomation(agentId, target.id) }
                            .onSuccess {
                                ok("已删除「${target.name}」", "Deleted \"${target.name}\"")
                                if (detailRoutineId == target.id) {
                                    detailRoutineId = null
                                    fallbackDetailRoutine = null
                                }
                                refresh(automations.filterNot { it.id == target.id })
                            }
                            .onFailure { fail(it, "删除失败", "Delete failed") }
                        deletingIds = deletingIds - target.id
                    }
                }) { Text(tr("删除", "Delete"), color = colors.danger) }
            },
            dismissButton = {
                TextButton(onClick = { pendingDelete = null }) { Text(tr("取消", "Cancel")) }
            }
        )
    }

    if (creating || editing != null) {
        RoutineEditorSheet(
            target = editing,
            deviceTz = deviceTz,
            isZh = isZh,
            isAdmin = isAdmin,
            saving = saving,
            onDismiss = {
                if (!saving) {
                    creating = false
                    editing = null
                }
            },
            onSave = { payload ->
                if (!saving) {
                    saving = true
                    val target = editing
                    val eventObj = if (payload.triggerType == "event") {
                        buildJsonObject { put("event", payload.eventType) }
                    } else {
                        null
                    }
                    scope.launch {
                        runCatching {
                            if (target == null) {
                                repository.api.createLocalAutomation(
                                    agentId = agentId,
                                    name = payload.name,
                                    triggerType = payload.triggerType,
                                    cron = payload.cron,
                                    timeZone = payload.timeZone,
                                    prompt = payload.prompt,
                                    triggerDescription = payload.triggerDescription,
                                    eventTrigger = eventObj,
                                    unattendedPolicy = payload.unattendedPolicy
                                )
                            } else {
                                repository.api.updateLocalAutomation(
                                    automationId = target.id,
                                    name = payload.name,
                                    triggerType = payload.triggerType,
                                    cron = payload.cron,
                                    timeZone = payload.timeZone,
                                    prompt = payload.prompt,
                                    triggerDescription = payload.triggerDescription,
                                    eventTrigger = eventObj,
                                    unattendedPolicy = payload.unattendedPolicy,
                                    enabled = target.enabled
                                )
                            }
                        }.onSuccess { resultItem ->
                            if (target == null) ok("已创建「${payload.name}」", "Created \"${payload.name}\"")
                            else ok("已保存「${payload.name}」", "Saved \"${payload.name}\"")
                            if (target == null && (payload.triggerType == "webhook" || resultItem.triggerType == "webhook")) {
                                fallbackDetailRoutine = resultItem.copy(
                                    triggerType = resultItem.triggerType.ifBlank { payload.triggerType }
                                )
                                detailRoutineId = resultItem.id
                            } else if (detailRoutineId == resultItem.id) {
                                fallbackDetailRoutine = resultItem
                            }
                            refresh(automations)
                            creating = false
                            editing = null
                        }.onFailure { err ->
                            fail(err, "保存失败", "Save failed")
                        }
                        saving = false
                    }
                }
            }
        )
    }
}

private data class RoutineEditorPayload(
    val name: String,
    val triggerType: String,
    val cron: String,
    val timeZone: String?,
    val prompt: String,
    val triggerDescription: String?,
    val eventType: String,
    val unattendedPolicy: String?
)

private fun resolveInitialEventType(item: AutomationItem?): String {
    if (item == null) return ROUTINE_EVENT_TYPES.first().first
    val existing = item.eventTrigger?.get("event")?.let { element ->
        runCatching { element.jsonPrimitive.content }.getOrNull()
    }?.trim()
    if (!existing.isNullOrEmpty() && ROUTINE_EVENT_TYPES.any { it.first == existing }) {
        return existing
    }
    val desc = item.triggerDescription?.trim()
    if (!desc.isNullOrEmpty()) {
        ROUTINE_EVENT_TYPES.firstOrNull { it.second.first == desc || it.second.second == desc }?.let {
            return it.first
        }
    }
    return ROUTINE_EVENT_TYPES.first().first
}

@OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)
@Composable
private fun RoutineEditorSheet(
    target: AutomationItem?,
    deviceTz: String,
    isZh: Boolean,
    isAdmin: Boolean,
    saving: Boolean,
    onDismiss: () -> Unit,
    onSave: (RoutineEditorPayload) -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    val initialTrigger = target?.triggerType?.trim()?.lowercase(Locale.US)?.takeIf {
        it in setOf("cron", "webhook", "event", "manual")
    } ?: "cron"
    val initialCron = target?.cron?.takeIf { it.isNotBlank() } ?: "0 9 * * *"
    val initialVisual = remember(target) { parseRoutineCronVisual(initialCron) }
    var name by remember(target) { mutableStateOf(target?.name ?: "") }
    var triggerType by remember(target) { mutableStateOf(initialTrigger) }
    var cron by remember(target) { mutableStateOf(initialCron) }
    var visual by remember(target) { mutableStateOf(initialVisual) }
    var advancedExpanded by remember(target) { mutableStateOf(initialVisual.frequency == "custom") }
    var showTimePicker by remember(target) { mutableStateOf(false) }
    var selectedTimeZone by remember(target) {
        mutableStateOf(target?.timeZone?.takeIf { it.isNotBlank() } ?: deviceTz)
    }
    var selectedEventType by remember(target) { mutableStateOf(resolveInitialEventType(target)) }
    var triggerDesc by remember(target) { mutableStateOf(target?.triggerDescription ?: "") }
    val initialPolicy = remember(target) { normalizeUnattendedPolicy(target?.unattendedPolicy) }
    var unattendedPolicy by remember(target) { mutableStateOf(initialPolicy) }
    var prompt by remember(target) { mutableStateOf(target?.prompt ?: "") }
    val policyOptions = remember(isAdmin) { availableUnattendedPolicies(isAdmin) }
    val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
    val tzOptions = remember(deviceTz, selectedTimeZone) {
        (listOf(deviceTz, selectedTimeZone) + COMMON_TIME_ZONES)
            .filter { it.isNotBlank() }
            .distinct()
    }
    val cronValid = isValidRoutineCron(cron)
    val canSave = name.isNotBlank() && prompt.isNotBlank() &&
        (triggerType != "cron" || cronValid) && !saving

    fun applyVisual(next: RoutineVisualCronState) {
        visual = next
        cron = buildVisualCronFromState(next)
    }

    fun updateVisual(next: RoutineVisualCronState) {
        if (saving) return
        haptics.tick()
        applyVisual(next)
    }

    ModalBottomSheet(
        onDismissRequest = { if (!saving) onDismiss() },
        sheetState = sheetState,
        containerColor = colors.bgHeader,
        shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet),
        contentWindowInsets = { WindowInsets(0) }
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .fillMaxHeight(0.92f)
                .windowInsetsPadding(WindowInsets.navigationBars.union(WindowInsets.ime))
                .padding(horizontal = 20.dp)
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 4.dp, bottom = 4.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Text(
                    text = if (target == null) tr("新建例行任务", "New Routine") else tr("编辑例行任务", "Edit Routine"),
                    color = colors.textPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier.weight(1f)
                )
                IconButton(
                    onClick = onDismiss,
                    enabled = !saving,
                    modifier = Modifier.size(36.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = tr("关闭", "Close"),
                        tint = colors.textPrimary,
                        modifier = Modifier.size(19.dp)
                    )
                }
            }

            Column(
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text(tr("名称 *", "Name *")) },
                    singleLine = true,
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth()
                )

                RokBotSegmentedTabs(
                    items = listOf("cron", "webhook", "event", "manual"),
                    selectedIndex = when (triggerType) {
                        "webhook" -> 1
                        "event" -> 2
                        "manual" -> 3
                        else -> 0
                    },
                    onSelect = { idx ->
                        if (!saving) {
                            triggerType = when (idx) {
                                1 -> "webhook"
                                2 -> "event"
                                3 -> "manual"
                                else -> "cron"
                            }
                        }
                    },
                    labelProvider = { mode ->
                        when (mode) {
                            "webhook" -> "Webhook"
                            "event" -> if (isZh) "事件" else "Event"
                            "manual" -> if (isZh) "手动" else "Manual"
                            else -> if (isZh) "定时" else "Cron"
                        }
                    }
                )

                when (triggerType) {
                    "cron" -> {
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = if (cronValid) {
                                colors.accent.copy(alpha = if (colors.isDark) 0.18f else 0.10f)
                            } else {
                                colors.danger.copy(alpha = if (colors.isDark) 0.18f else 0.10f)
                            },
                            border = BorderStroke(
                                RokBotSize.border,
                                if (cronValid) colors.accent.copy(alpha = 0.28f) else colors.danger.copy(alpha = 0.35f)
                            ),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Text(
                                text = if (cronValid) {
                                    tr(
                                        "将在：${describeRoutineCron(cron, true)} 执行",
                                        "Runs: ${describeRoutineCron(cron, false)}"
                                    )
                                } else {
                                    tr("Cron 表达式无效", "Invalid cron expression")
                                },
                                color = if (cronValid) colors.textPrimary else colors.danger,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 10.dp)
                            )
                        }

                        Text(
                            text = tr("重复频率", "Frequency"),
                            color = colors.textSecondary,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold
                        )
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            listOf(
                                "hourly" to tr("每小时", "Hourly"),
                                "daily" to tr("每天", "Daily"),
                                "weekdays" to tr("工作日", "Weekdays"),
                                "weekly" to tr("每周", "Weekly"),
                                "monthly" to tr("每月", "Monthly"),
                                "interval" to tr("间隔", "Interval"),
                                "custom" to tr("自定义", "Custom")
                            ).forEach { (freqKey, label) ->
                                val selected = visual.frequency == freqKey
                                Surface(
                                    onClick = {
                                        if (!saving) {
                                            haptics.tick()
                                            val base = visual
                                            val next = when (freqKey) {
                                                "weekly" -> base.copy(
                                                    frequency = "weekly",
                                                    weekdays = base.weekdays.ifEmpty { setOf(1) }
                                                )
                                                "monthly" -> base.copy(
                                                    frequency = "monthly",
                                                    dayOfMonth = base.dayOfMonth.coerceIn(1, 31)
                                                )
                                                "interval" -> base.copy(
                                                    frequency = "interval",
                                                    minute = 0,
                                                    intervalValue = if (base.intervalUnit == "hour") {
                                                        base.intervalValue.coerceIn(1, 23)
                                                    } else {
                                                        base.intervalValue.coerceIn(1, 59)
                                                    }
                                                )
                                                "custom" -> base.copy(frequency = "custom", customCron = cron)
                                                else -> base.copy(frequency = freqKey)
                                            }
                                            visual = next
                                            cron = if (freqKey == "custom") cron else buildVisualCronFromState(next)
                                            advancedExpanded = freqKey == "custom"
                                        }
                                    },
                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                    color = if (selected) colors.accent else colors.bgSurface2
                                ) {
                                    Text(
                                        text = label,
                                        color = if (selected) colors.accentText else colors.textPrimary,
                                        fontSize = 12.sp,
                                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp)
                                    )
                                }
                            }
                        }

                        when (visual.frequency) {
                            "hourly" -> {
                                Text(
                                    text = tr("每小时的第几分钟", "Minute of hour"),
                                    color = colors.textSecondary,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold
                                )
                                RoutineDropdown(
                                    selectedValue = visual.minute.toString(),
                                    selectedText = ":${pad2Kt(visual.minute)}",
                                    options = (0..59).map { it.toString() to ":${pad2Kt(it)}" },
                                    onSelect = { value ->
                                        val minute = value.toIntOrNull()?.coerceIn(0, 59) ?: 0
                                        haptics.tick()
                                        applyVisual(visual.copy(minute = minute))
                                    },
                                    enabled = !saving,
                                    modifier = Modifier.fillMaxWidth()
                                )
                            }
                            "daily", "weekdays", "weekly", "monthly" -> {
                                if (visual.frequency == "weekly") {
                                    Text(
                                        text = tr("每周重复日期（可多选）", "Days of week (multi-select)"),
                                        color = colors.textSecondary,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.SemiBold
                                    )
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                        verticalAlignment = Alignment.CenterVertically
                                    ) {
                                        listOf(1, 2, 3, 4, 5, 6, 0).forEach { day ->
                                            val selectedDay = visual.weekdays.contains(day)
                                            Surface(
                                                onClick = {
                                                    if (!saving) {
                                                        haptics.tick()
                                                        val nextDays = if (selectedDay) {
                                                            if (visual.weekdays.size <= 1) {
                                                                visual.weekdays
                                                            } else {
                                                                visual.weekdays - day
                                                            }
                                                        } else {
                                                            visual.weekdays + day
                                                        }
                                                        applyVisual(visual.copy(weekdays = nextDays))
                                                    }
                                                },
                                                modifier = Modifier.weight(1f),
                                                shape = RoundedCornerShape(10.dp),
                                                color = if (selectedDay) colors.accent else colors.bgSurface2,
                                                border = BorderStroke(
                                                    RokBotSize.border,
                                                    if (selectedDay) colors.accent else colors.border
                                                )
                                            ) {
                                                Text(
                                                    text = if (isZh) WEEKDAY_ZH_NAMES[day] else WEEKDAY_EN_SHORT[day],
                                                    color = if (selectedDay) colors.accentText else colors.textPrimary,
                                                    fontSize = 12.sp,
                                                    fontWeight = if (selectedDay) FontWeight.SemiBold else FontWeight.Normal,
                                                    textAlign = TextAlign.Center,
                                                    modifier = Modifier.fillMaxWidth().padding(vertical = 9.dp)
                                                )
                                            }
                                        }
                                    }
                                }
                                if (visual.frequency == "monthly") {
                                    Text(
                                        text = tr("每月第几日", "Day of month"),
                                        color = colors.textSecondary,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.SemiBold
                                    )
                                    RoutineDropdown(
                                        selectedValue = visual.dayOfMonth.toString(),
                                        selectedText = if (isZh) "${visual.dayOfMonth} 日" else "Day ${visual.dayOfMonth}",
                                        options = (1..31).map { day ->
                                            day.toString() to if (isZh) "$day 日" else "Day $day"
                                        },
                                        onSelect = { value ->
                                            val day = value.toIntOrNull()?.coerceIn(1, 31) ?: 1
                                            haptics.tick()
                                            applyVisual(visual.copy(dayOfMonth = day))
                                        },
                                        enabled = !saving,
                                        modifier = Modifier.fillMaxWidth()
                                    )
                                }
                                Surface(
                                    onClick = { if (!saving) showTimePicker = true },
                                    shape = RoundedCornerShape(14.dp),
                                    color = colors.bgSurface2,
                                    border = BorderStroke(RokBotSize.border, colors.border),
                                    modifier = Modifier.fillMaxWidth()
                                ) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 14.dp, vertical = 12.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween
                                    ) {
                                        Text(
                                            text = tr("执行时间", "Time"),
                                            color = colors.textSecondary,
                                            fontSize = 13.sp,
                                            fontWeight = FontWeight.Medium
                                        )
                                        Text(
                                            text = "${pad2Kt(visual.hour)}:${pad2Kt(visual.minute)}",
                                            color = colors.textPrimary,
                                            fontSize = 16.sp,
                                            fontWeight = FontWeight.SemiBold
                                        )
                                    }
                                }
                            }
                            "interval" -> {
                                Text(
                                    text = tr("间隔单位", "Interval unit"),
                                    color = colors.textSecondary,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold
                                )
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.spacedBy(8.dp)
                                ) {
                                    listOf("minute" to tr("分钟", "Minutes"), "hour" to tr("小时", "Hours")).forEach { (unitKey, label) ->
                                        val selectedUnit = visual.intervalUnit == unitKey
                                        Surface(
                                            onClick = {
                                                if (!saving) {
                                                    haptics.tick()
                                                    val maxValue = if (unitKey == "hour") 23 else 59
                                                    applyVisual(
                                                        visual.copy(
                                                            intervalUnit = unitKey,
                                                            intervalValue = visual.intervalValue.coerceIn(1, maxValue)
                                                        )
                                                    )
                                                }
                                            },
                                            shape = RoundedCornerShape(RokBotRadius.pill),
                                            color = if (selectedUnit) colors.accent else colors.bgSurface2,
                                            modifier = Modifier.weight(1f)
                                        ) {
                                            Text(
                                                text = label,
                                                color = if (selectedUnit) colors.accentText else colors.textPrimary,
                                                fontSize = 12.sp,
                                                fontWeight = if (selectedUnit) FontWeight.SemiBold else FontWeight.Normal,
                                                textAlign = TextAlign.Center,
                                                modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp)
                                            )
                                        }
                                    }
                                }
                                Text(
                                    text = tr("间隔步长", "Interval step"),
                                    color = colors.textSecondary,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.SemiBold
                                )
                                val intervalMax = if (visual.intervalUnit == "hour") 23 else 59
                                val currentValue = visual.intervalValue.coerceIn(1, intervalMax)
                                val unitText = if (visual.intervalUnit == "hour") {
                                    tr("小时", "hours")
                                } else {
                                    tr("分钟", "minutes")
                                }
                                RoutineDropdown(
                                    selectedValue = currentValue.toString(),
                                    selectedText = "$currentValue $unitText",
                                    options = (1..intervalMax).map { value -> value.toString() to "$value $unitText" },
                                    onSelect = { value ->
                                        val intervalValue = value.toIntOrNull()?.coerceIn(1, intervalMax) ?: 1
                                        haptics.tick()
                                        applyVisual(visual.copy(intervalValue = intervalValue))
                                    },
                                    enabled = !saving,
                                    modifier = Modifier.fillMaxWidth()
                                )
                            }
                            "custom" -> {
                                Text(
                                    text = tr(
                                        "复杂表达式请在下方 Cron 输入框中编辑，原表达式会被完整保留。",
                                        "Edit complex expressions in the Cron field below; the original value is preserved."
                                    ),
                                    color = colors.textMuted,
                                    fontSize = 12.sp
                                )
                            }
                        }

                        if (visual.frequency != "custom") {
                            Surface(
                                onClick = { if (!saving) advancedExpanded = !advancedExpanded },
                                shape = RoundedCornerShape(12.dp),
                                color = colors.bgSurface2,
                                border = BorderStroke(RokBotSize.border, colors.border),
                                modifier = Modifier.fillMaxWidth()
                            ) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween
                                ) {
                                    Text(
                                        text = tr(
                                            "高级：Cron 表达式（$cron）",
                                            "Advanced: Cron expression ($cron)"
                                        ),
                                        color = colors.textSecondary,
                                        fontSize = 12.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f)
                                    )
                                    Icon(
                                        imageVector = if (advancedExpanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                                        contentDescription = null,
                                        tint = colors.textMuted,
                                        modifier = Modifier.size(18.dp)
                                    )
                                }
                            }
                        }

                        if (visual.frequency == "custom" || advancedExpanded) {
                            OutlinedTextField(
                                value = cron,
                                onValueChange = { nextCron ->
                                    cron = nextCron
                                    val parsedVisual = parseRoutineCronVisual(nextCron)
                                    visual = parsedVisual
                                    if (parsedVisual.frequency == "custom") {
                                        advancedExpanded = true
                                    }
                                },
                                label = { Text(tr("Cron 表达式", "Cron expression")) },
                                singleLine = true,
                                enabled = !saving,
                                isError = !cronValid,
                                modifier = Modifier.fillMaxWidth()
                            )
                        }

                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp)
                        ) {
                            Text(
                                text = tr("执行时区", "Time Zone"),
                                color = colors.textSecondary,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium
                            )
                            val tzLabel = if (selectedTimeZone == deviceTz) {
                                "$selectedTimeZone (${tr("本机", "Device")})"
                            } else {
                                selectedTimeZone
                            }
                            RoutineDropdown(
                                selectedValue = selectedTimeZone,
                                selectedText = tzLabel,
                                options = tzOptions.map { tz ->
                                    tz to if (tz == deviceTz) "$tz (${tr("本机", "Device")})" else tz
                                },
                                onSelect = { tz ->
                                    if (!saving) {
                                        haptics.tick()
                                        selectedTimeZone = tz
                                    }
                                },
                                enabled = !saving,
                                modifier = Modifier.weight(1f)
                            )
                        }
                    }
                    "webhook" -> {
                        Surface(
                            shape = RoundedCornerShape(12.dp),
                            color = colors.bgSurface2,
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Row(
                                modifier = Modifier.padding(10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Icon(Icons.Rounded.Public, contentDescription = null, tint = colors.blueAccent, modifier = Modifier.size(18.dp))
                                Text(
                                    text = tr(
                                        "创建后将自动生成专属 Webhook 地址与 Bearer 密钥。",
                                        "A dedicated Webhook URL and Bearer secret will be generated."
                                    ),
                                    color = colors.textSecondary,
                                    fontSize = 12.sp
                                )
                            }
                        }
                    }
                    "event" -> {
                        Text(
                            tr("触发事件类型", "Event Trigger"),
                            color = colors.textSecondary,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold
                        )
                        FlowRow(
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            ROUTINE_EVENT_TYPES.forEach { (evKey, labels) ->
                                val selected = selectedEventType == evKey
                                Surface(
                                    onClick = {
                                        if (!saving) {
                                            selectedEventType = evKey
                                            if (triggerDesc.isBlank()) triggerDesc = if (isZh) labels.first else labels.second
                                        }
                                    },
                                    shape = RoundedCornerShape(RokBotRadius.pill),
                                    color = if (selected) colors.accent else colors.bgSurface2
                                ) {
                                    Text(
                                        text = if (isZh) labels.first else labels.second,
                                        color = if (selected) colors.accentText else colors.textPrimary,
                                        fontSize = 12.sp,
                                        modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
                                    )
                                }
                            }
                        }
                        OutlinedTextField(
                            value = triggerDesc,
                            onValueChange = { triggerDesc = it },
                            label = { Text(tr("触发条件描述", "Trigger description")) },
                            singleLine = true,
                            enabled = !saving,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                    "manual" -> {
                        OutlinedTextField(
                            value = triggerDesc,
                            onValueChange = { triggerDesc = it },
                            label = { Text(tr("手动触发说明（可选）", "Manual trigger note (optional)")) },
                            singleLine = true,
                            enabled = !saving,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                }

                Column(
                    modifier = Modifier.fillMaxWidth(),
                    verticalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Text(
                        text = tr("无人值守审批策略", "Unattended Approval Policy"),
                        color = colors.textSecondary,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                        modifier = Modifier.fillMaxWidth()
                    ) {
                        policyOptions.forEach { policyKey ->
                            val selected = unattendedPolicy == policyKey
                            Surface(
                                onClick = {
                                    if (!saving) {
                                        haptics.tick()
                                        unattendedPolicy = policyKey
                                    }
                                },
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                color = if (selected) {
                                    if (policyKey == "allow-all") colors.warning else colors.accent
                                } else {
                                    colors.bgSurface2
                                }
                            ) {
                                Text(
                                    text = unattendedPolicyLabel(policyKey, isZh, isAdmin),
                                    color = if (selected) {
                                        if (policyKey == "allow-all") colors.bgPaper else colors.accentText
                                    } else {
                                        colors.textPrimary
                                    },
                                    fontSize = 12.sp,
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                    modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
                                )
                            }
                        }
                    }
                    Text(
                        text = unattendedPolicyDescription(unattendedPolicy, isZh, isAdmin),
                        color = colors.textMuted,
                        fontSize = 11.5.sp,
                        lineHeight = 16.sp
                    )
                    if (unattendedPolicy == "allow-all") {
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = colors.warning.copy(alpha = if (colors.isDark) 0.18f else 0.12f),
                            border = BorderStroke(RokBotSize.border, colors.warning.copy(alpha = 0.4f)),
                            modifier = Modifier.fillMaxWidth()
                        ) {
                            Row(
                                modifier = Modifier.padding(10.dp),
                                verticalAlignment = Alignment.Top,
                                horizontalArrangement = Arrangement.spacedBy(8.dp)
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.WarningAmber,
                                    contentDescription = null,
                                    tint = colors.warning,
                                    modifier = Modifier.size(17.dp)
                                )
                                Text(
                                    text = unattendedPolicyRiskWarning(isAdmin, isZh),
                                    color = colors.textPrimary,
                                    fontSize = 11.5.sp,
                                    lineHeight = 16.sp
                                )
                            }
                        }
                    }
                }

                OutlinedTextField(
                    value = prompt,
                    onValueChange = { prompt = it },
                    label = { Text(tr("指令 / 提示词 *", "Instructions *")) },
                    minLines = 3,
                    enabled = !saving,
                    modifier = Modifier.fillMaxWidth()
                )
            }

            Spacer(Modifier.height(10.dp))
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                OutlinedButton(
                    onClick = onDismiss,
                    enabled = !saving,
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    modifier = Modifier.weight(1f)
                ) {
                    Text(tr("取消", "Cancel"))
                }
                Button(
                    enabled = canSave,
                    onClick = {
                        if (canSave) {
                            val effectiveCron = if (triggerType == "cron") {
                                normalizeCronMacroKt(cron.trim().ifEmpty { "0 9 * * *" })
                            } else {
                                ""
                            }
                            val policyToSend = unattendedPolicy
                            onSave(
                                RoutineEditorPayload(
                                    name = name.trim(),
                                    triggerType = triggerType,
                                    cron = effectiveCron,
                                    timeZone = if (triggerType == "cron") selectedTimeZone else null,
                                    prompt = prompt.trim(),
                                    triggerDescription = triggerDesc.trim().takeIf { it.isNotEmpty() },
                                    eventType = selectedEventType,
                                    unattendedPolicy = policyToSend
                                )
                            )
                        }
                    },
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.accent,
                        contentColor = colors.accentText
                    ),
                    modifier = Modifier.weight(1f)
                ) {
                    if (saving) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 2.dp,
                            color = colors.accentText
                        )
                    } else {
                        Text(tr("保存", "Save"), fontWeight = FontWeight.SemiBold)
                    }
                }
            }
            Spacer(Modifier.height(8.dp))
        }
    }

    if (showTimePicker) {
        RoutineTimePickerDialog(
            initialHour = visual.hour,
            initialMinute = visual.minute,
            isZh = isZh,
            onDismiss = { showTimePicker = false },
            onConfirm = { hour, minute ->
                showTimePicker = false
                haptics.tick()
                applyVisual(
                    visual.copy(
                        hour = hour.coerceIn(0, 23),
                        minute = minute.coerceIn(0, 59)
                    )
                )
            }
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun RoutineTimePickerDialog(
    initialHour: Int,
    initialMinute: Int,
    isZh: Boolean,
    onDismiss: () -> Unit,
    onConfirm: (Int, Int) -> Unit
) {
    val colors = RokBotPalette
    val state = rememberTimePickerState(
        initialHour = initialHour.coerceIn(0, 23),
        initialMinute = initialMinute.coerceIn(0, 59),
        is24Hour = true
    )
    var inputMode by remember { mutableStateOf(false) }
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false)
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(16.dp),
            contentAlignment = Alignment.Center
        ) {
            Surface(
                shape = RoundedCornerShape(28.dp),
                color = colors.bgCard,
                tonalElevation = 6.dp,
                modifier = Modifier
                    .fillMaxWidth()
                    .widthIn(max = 360.dp)
            ) {
                Column(
                    modifier = Modifier.padding(16.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween
                    ) {
                        Text(
                            text = if (isZh) "执行时间" else "Time",
                            color = colors.textPrimary,
                            fontSize = 16.sp,
                            fontWeight = FontWeight.SemiBold
                        )
                        TextButton(onClick = { inputMode = !inputMode }) {
                            Text(if (inputMode) (if (isZh) "时钟拨盘" else "Dial") else (if (isZh) "键盘输入" else "Keyboard"))
                        }
                    }
                    if (inputMode) {
                        TimeInput(state = state)
                    } else {
                        TimePicker(state = state)
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.End,
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        TextButton(onClick = onDismiss) { Text(if (isZh) "取消" else "Cancel") }
                        Spacer(Modifier.width(8.dp))
                        Button(
                            onClick = { onConfirm(state.hour, state.minute) },
                            shape = RoundedCornerShape(RokBotRadius.pill)
                        ) {
                            Text(if (isZh) "确定" else "OK")
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun RoutineDropdown(
    selectedValue: String,
    selectedText: String,
    options: List<Pair<String, String>>,
    onSelect: (String) -> Unit,
    enabled: Boolean = true,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    var expanded by remember { mutableStateOf(false) }
    Box(modifier = modifier) {
        Surface(
            onClick = { if (enabled) expanded = true },
            enabled = enabled,
            shape = RoundedCornerShape(12.dp),
            color = colors.bgSurface2,
            border = BorderStroke(RokBotSize.border, colors.border),
            modifier = Modifier.fillMaxWidth()
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween
            ) {
                Text(
                    text = selectedText,
                    color = if (enabled) colors.textPrimary else colors.textMuted,
                    fontSize = 13.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f)
                )
                Icon(
                    imageVector = Icons.Rounded.ExpandMore,
                    contentDescription = null,
                    tint = colors.textMuted,
                    modifier = Modifier.size(18.dp)
                )
            }
        }
        DropdownMenu(
            expanded = expanded,
            onDismissRequest = { expanded = false },
            containerColor = colors.bgCard,
            modifier = Modifier.heightIn(max = 280.dp)
        ) {
            options.forEach { (value, label) ->
                DropdownMenuItem(
                    text = {
                        Text(
                            text = label,
                            color = if (value == selectedValue) colors.accent else colors.textPrimary,
                            fontSize = 13.sp
                        )
                    },
                    onClick = {
                        expanded = false
                        onSelect(value)
                    }
                )
            }
        }
    }
}
