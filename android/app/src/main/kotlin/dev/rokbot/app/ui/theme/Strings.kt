package dev.rokbot.app.ui.theme

import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import dev.rokbot.design.tokens.RokBotAvatarPalette
import dev.rokbot.nativeapp.Localize
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

val LocalIsChinese = staticCompositionLocalOf { false }
val LocalLocaleCode = staticCompositionLocalOf { "zh-CN" }

@Composable
fun tr(zh: String, en: String): String {
    val code = LocalLocaleCode.current
    if (code == "zh-CN" || code == "zh") return zh
    if (code == "en") return en
    val context = LocalContext.current
    return Localize.tForCode(context, code, zh, en)
}

fun trCtx(context: Context, zh: String, en: String): String {
    return Localize.t(context, zh, en)
}

data class AvatarColorSwatch(
    val id: String,
    val labelZh: String,
    val labelEn: String,
    val color: Color,
    val darkColor: Color = color,
    val legacyHexAliases: List<String> = emptyList()
)

object AvatarHelpers {
    /** Canonical 7 core RokBot avatar swatches with exact reference hexes + Tailwind aliases. */
    val corePalette: List<AvatarColorSwatch> = listOf(
        AvatarColorSwatch("blue", "海蓝", "Blue", Color(0xFF1084FE), Color(0xFF2A92FE), listOf("#1084FE", "#2A92FE", "#3B82F6", "#2563EB")),
        AvatarColorSwatch("violet", "星紫", "Violet", Color(0xFF9159FE), Color(0xFF9159FE), listOf("#9159FE", "#8B5CF6", "#7C3AED")),
        AvatarColorSwatch("magenta", "玫红", "Magenta", Color(0xFFFF309B), Color(0xFFFF47A6), listOf("#FF309B", "#FF47A6", "#EC4899", "#DB2777")),
        AvatarColorSwatch("orange", "暖橙", "Orange", Color(0xFFFF6700), Color(0xFFFF781C), listOf("#FF6700", "#FF781C", "#F59E0B", "#EA580C")),
        AvatarColorSwatch("green", "翠绿", "Green", Color(0xFF00C972), Color(0xFF00C972), listOf("#00C972", "#10B981", "#059669")),
        AvatarColorSwatch("cyan", "青碧", "Cyan", Color(0xFF00BCA6), Color(0xFF1CC3B0), listOf("#00BCA6", "#1CC3B0", "#06B6D4", "#0891B2")),
        AvatarColorSwatch("red", "绯红", "Red", Color(0xFFFF263C), Color(0xFFFF3E51), listOf("#FF263C", "#FF3E51", "#EF4444", "#DC2626"))
    )

    /** Extended 5 canonical swatches (12-color reference set). */
    val extendedPalette: List<AvatarColorSwatch> = listOf(
        AvatarColorSwatch("yellow", "琥珀黄", "Yellow", Color(0xFFFF9800), Color(0xFFFFA31C), listOf("#FF9800", "#FFA31C", "#EAB308")),
        AvatarColorSwatch("lemon", "柠檬黄", "Lemon", Color(0xFFFFD400), Color(0xFFFFD91C), listOf("#FFD400", "#FFD91C", "#FACC15")),
        AvatarColorSwatch("brown", "暖棕", "Brown", Color(0xFF936439), Color(0xFFA27952), listOf("#936439", "#A27952", "#92400E")),
        AvatarColorSwatch("black", "曜黑", "Black", Color(0xFF141414), Color(0xFFFFFFFF), listOf("#141414", "#000000", "#111827")),
        AvatarColorSwatch("gray", "岩灰", "Gray", Color(0xFF777777), Color(0xFFB7B7B7), listOf("#777777", "#B7B7B7", "#6B7280", "#64748B"))
    )

    val allPalette: List<AvatarColorSwatch> = corePalette + extendedPalette

    val namedColors: Map<String, Color> = mapOf(
        "blue" to Color(0xFF1084FE),
        "violet" to Color(0xFF9159FE),
        "purple" to Color(0xFF9159FE),
        "orange" to Color(0xFFFF6700),
        "magenta" to Color(0xFFFF309B),
        "pink" to Color(0xFFFF309B),
        "cyan" to Color(0xFF00BCA6),
        "teal" to Color(0xFF00BCA6),
        "green" to Color(0xFF00C972),
        "emerald" to Color(0xFF00C972),
        "red" to Color(0xFFFF263C),
        "yellow" to Color(0xFFFF9800),
        "lemon" to Color(0xFFFFD400),
        "black" to Color(0xFF141414),
        "gray" to Color(0xFF777777),
        "grey" to Color(0xFF777777),
        "brown" to Color(0xFF936439)
    )

    private val nameAliases: Map<String, String> = mapOf(
        "purple" to "violet",
        "pink" to "magenta",
        "teal" to "cyan",
        "emerald" to "green",
        "grey" to "gray"
    )

    private val hexToCanonicalId: Map<String, String> = buildMap {
        for (swatch in allPalette) {
            for (hex in swatch.legacyHexAliases) {
                put(hex.uppercase(Locale.US), swatch.id)
            }
        }
    }

    /**
     * Resolves any named color, canonical hex, or legacy Tailwind hex to its canonical swatch ID
     * (`blue`, `violet`, `magenta`, `orange`, `green`, `cyan`, `red`, `yellow`, `lemon`, `brown`,
     * `black`, `gray`) so swatch selection rings always stay in sync.
     */
    fun canonicalColorId(raw: String?): String? {
        val cleaned = raw?.trim().orEmpty()
        if (cleaned.isEmpty()) return null
        val lower = cleaned.lowercase(Locale.US)
        if (allPalette.any { it.id == lower }) return lower
        nameAliases[lower]?.let { return it }
        if (cleaned.startsWith("#")) {
            val upperHex = cleaned.uppercase(Locale.US)
            hexToCanonicalId[upperHex]?.let { return it }
            // Also normalize 8-digit #FFRRGGBB to #RRGGBB
            if (upperHex.length == 9 && upperHex.startsWith("#FF")) {
                hexToCanonicalId["#" + upperHex.substring(3)]?.let { return it }
            }
        }
        return null
    }

    fun swatchFor(raw: String?): AvatarColorSwatch? {
        val id = canonicalColorId(raw) ?: return null
        return allPalette.find { it.id == id }
    }

    fun parseColor(raw: String?): Color? {
        val cleaned = raw?.trim().orEmpty()
        if (cleaned.isEmpty()) return null
        namedColors[cleaned.lowercase(Locale.US)]?.let { return it }
        if (!cleaned.startsWith("#")) return null
        val hex = cleaned.substring(1)
        return when (hex.length) {
            6 -> hex.toLongOrNull(16)?.let { Color(0xFF000000L or it) }
            8 -> hex.toLongOrNull(16)?.let { Color(it) }
            3 -> {
                val r = hex[0].digitToIntOrNull(16) ?: return null
                val g = hex[1].digitToIntOrNull(16) ?: return null
                val b = hex[2].digitToIntOrNull(16) ?: return null
                val rgb = ((r * 17) shl 16) or ((g * 17) shl 8) or (b * 17)
                Color(0xFF000000L or rgb.toLong())
            }
            else -> null
        }
    }

    fun colorFor(agentId: String): Color {
        val colors = RokBotAvatarPalette.colors
        if (agentId.isEmpty()) return colors.first()
        var hash = 0
        for (ch in agentId) {
            hash = (hash * 31 + ch.code)
        }
        val idx = ((hash % colors.size) + colors.size) % colors.size
        return colors[idx]
    }

    private val WHITESPACE_REGEX = Regex("\\s+")

    fun initials(name: String): String {
        val trimmed = name.trim()
        if (trimmed.isEmpty()) return "B"
        val first = trimmed[0]
        if (isCjk(first)) {
            return first.toString()
        }
        val parts = trimmed.split(WHITESPACE_REGEX).filter { it.isNotEmpty() }
        return when {
            parts.size >= 2 -> "${parts[0][0].uppercaseChar()}${parts[1][0].uppercaseChar()}"
            parts.size == 1 -> parts[0].take(2).uppercase(Locale.US)
            else -> "B"
        }
    }

    private fun isCjk(ch: Char): Boolean {
        val block = Character.UnicodeBlock.of(ch)
        return block == Character.UnicodeBlock.CJK_UNIFIED_IDEOGRAPHS ||
            block == Character.UnicodeBlock.CJK_UNIFIED_IDEOGRAPHS_EXTENSION_A ||
            block == Character.UnicodeBlock.CJK_UNIFIED_IDEOGRAPHS_EXTENSION_B ||
            block == Character.UnicodeBlock.HIRAGANA ||
            block == Character.UnicodeBlock.KATAKANA ||
            block == Character.UnicodeBlock.HANGUL_SYLLABLES
    }
}

object TimeFormatter {
    private val FMT_HH_MM: DateTimeFormatter = DateTimeFormatter.ofPattern("HH:mm", Locale.US)
    private val FMT_M_D: DateTimeFormatter = DateTimeFormatter.ofPattern("M/d", Locale.US)
    private val FMT_YYYY_M_D: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy/M/d", Locale.US)
    private val FMT_YYYY_M_D_HH_MM: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy/M/d HH:mm", Locale.US)
    private val FMT_ZH_M_D_HH_MM: DateTimeFormatter = DateTimeFormatter.ofPattern("M月d日 HH:mm", Locale.SIMPLIFIED_CHINESE)
    private val FMT_ZH_YYYY_M_D_HH_MM: DateTimeFormatter = DateTimeFormatter.ofPattern("yyyy年M月d日 HH:mm", Locale.SIMPLIFIED_CHINESE)
    private val FMT_EN_MMM_D_HH_MM: DateTimeFormatter = DateTimeFormatter.ofPattern("MMM d, HH:mm", Locale.ENGLISH)
    private val FMT_ZH_EEE: DateTimeFormatter = DateTimeFormatter.ofPattern("EEE", Locale.SIMPLIFIED_CHINESE)
    private val FMT_EN_EEE: DateTimeFormatter = DateTimeFormatter.ofPattern("EEE", Locale.ENGLISH)
    private val zoneCache = ConcurrentHashMap<String, ZoneId>()

    fun formatListTimestamp(epochMs: Long, isZh: Boolean, timeZoneId: String? = null): String {
        if (epochMs <= 0L) return ""
        val zone = resolveZoneId(timeZoneId)
        val zdtMsg = Instant.ofEpochMilli(epochMs).atZone(zone)
        val zdtNow = Instant.now().atZone(zone)
        val msgDate = zdtMsg.toLocalDate()
        val nowDate = zdtNow.toLocalDate()

        if (msgDate == nowDate) {
            return FMT_HH_MM.format(zdtMsg)
        }
        if (msgDate == nowDate.minusDays(1)) {
            return if (isZh) "昨天" else "Yesterday"
        }
        val diffDays = (zdtNow.toInstant().toEpochMilli() - epochMs) / 86_400_000L
        if (diffDays in 0..6) {
            return (if (isZh) FMT_ZH_EEE else FMT_EN_EEE).format(zdtMsg)
        }
        return if (msgDate.year == nowDate.year) {
            FMT_M_D.format(zdtMsg)
        } else {
            FMT_YYYY_M_D.format(zdtMsg)
        }
    }

    internal fun currentDate(timeZoneId: String? = null): LocalDate {
        val zone = resolveZoneId(timeZoneId)
        return Instant.now().atZone(zone).toLocalDate()
    }

    fun formatSeparatorTimestamp(
        epochMs: Long,
        isZh: Boolean,
        timeZoneId: String? = null,
        nowDateOverride: LocalDate? = null
    ): String {
        if (epochMs <= 0L) return ""
        val zone = resolveZoneId(timeZoneId)
        val zdtMsg = Instant.ofEpochMilli(epochMs).atZone(zone)
        val msgDate: LocalDate = zdtMsg.toLocalDate()
        val nowDate: LocalDate = nowDateOverride ?: Instant.now().atZone(zone).toLocalDate()
        val hm = FMT_HH_MM.format(zdtMsg)

        if (msgDate == nowDate) {
            return if (isZh) "今天 $hm" else "Today $hm"
        }
        if (msgDate == nowDate.minusDays(1)) {
            return if (isZh) "昨天 $hm" else "Yesterday $hm"
        }
        return if (msgDate.year == nowDate.year) {
            (if (isZh) FMT_ZH_M_D_HH_MM else FMT_EN_MMM_D_HH_MM).format(zdtMsg)
        } else {
            (if (isZh) FMT_ZH_YYYY_M_D_HH_MM else FMT_YYYY_M_D_HH_MM).format(zdtMsg)
        }
    }

    fun formatClock(epochMs: Long, timeZoneId: String? = null): String {
        if (epochMs <= 0L) return ""
        val zone = resolveZoneId(timeZoneId)
        return FMT_HH_MM.format(Instant.ofEpochMilli(epochMs).atZone(zone))
    }

    private fun resolveZoneId(id: String?): ZoneId {
        if (id.isNullOrBlank()) return ZoneId.systemDefault()
        return zoneCache.computeIfAbsent(id) { raw ->
            runCatching { ZoneId.of(raw) }.getOrElse { ZoneId.systemDefault() }
        }
    }
}
