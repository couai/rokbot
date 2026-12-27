package dev.rokbot.app.widget

import androidx.compose.ui.graphics.toArgb
import dev.rokbot.app.ui.theme.AvatarHelpers
import kotlinx.serialization.Serializable
import kotlin.math.roundToInt

/**
 * User-configurable appearance and behavior settings for RokBot's Home Screen Widgets.
 */
@Serializable
data class WidgetStyleConfig(
    val surfaceStyle: String = SURFACE_MINIMAL,
    val colorMode: String = COLOR_SYSTEM,
    val density: String = DENSITY_COMFORTABLE,
    val showVoiceButton: Boolean = true,
    val showPreview: Boolean = true,
    val autoRotate: Boolean = true
) {
    fun normalized(): WidgetStyleConfig = copy(
        surfaceStyle = when (surfaceStyle.lowercase()) {
            SURFACE_TINTED -> SURFACE_TINTED
            SURFACE_MONOCHROME -> SURFACE_MONOCHROME
            else -> SURFACE_MINIMAL
        },
        colorMode = when (colorMode.lowercase()) {
            COLOR_LIGHT -> COLOR_LIGHT
            COLOR_DARK -> COLOR_DARK
            else -> COLOR_SYSTEM
        },
        density = when (density.lowercase()) {
            DENSITY_COMPACT -> DENSITY_COMPACT
            else -> DENSITY_COMFORTABLE
        }
    )

    val isCompact: Boolean
        get() = density == DENSITY_COMPACT

    fun surfaceLabel(isZh: Boolean): String = when (surfaceStyle) {
        SURFACE_TINTED -> if (isZh) "柔色氛围" else "Tinted"
        SURFACE_MONOCHROME -> if (isZh) "墨黑质感" else "Ink"
        else -> if (isZh) "纯净极简" else "Minimal"
    }

    fun colorModeLabel(isZh: Boolean): String = when (colorMode) {
        COLOR_LIGHT -> if (isZh) "浅色" else "Light"
        COLOR_DARK -> if (isZh) "深色" else "Dark"
        else -> if (isZh) "跟随系统" else "System"
    }

    fun densityLabel(isZh: Boolean): String = when (density) {
        DENSITY_COMPACT -> if (isZh) "紧致" else "Compact"
        else -> if (isZh) "舒展" else "Standard"
    }

    companion object {
        const val SURFACE_MINIMAL = "minimal"
        const val SURFACE_TINTED = "tinted"
        const val SURFACE_MONOCHROME = "monochrome"

        const val COLOR_SYSTEM = "system"
        const val COLOR_LIGHT = "light"
        const val COLOR_DARK = "dark"

        const val DENSITY_COMFORTABLE = "comfortable"
        const val DENSITY_COMPACT = "compact"

        val DEFAULT = WidgetStyleConfig()
    }
}

data class WidgetResolvedPalette(
    val cardBgArgb: Int,
    val tileBgArgb: Int,
    val borderArgb: Int,
    val hairlineArgb: Int,
    val textPrimaryArgb: Int,
    val textSecondaryArgb: Int,
    val textMutedArgb: Int,
    val pendingArgb: Int,
    val runningArgb: Int,
    val unreadArgb: Int,
    val isDark: Boolean
)

object WidgetStylePalette {
    fun resolve(
        style: WidgetStyleConfig,
        heroColorKey: String?,
        isSystemDark: Boolean
    ): WidgetResolvedPalette {
        val norm = style.normalized()
        val effectiveDark = when (norm.colorMode) {
            WidgetStyleConfig.COLOR_LIGHT -> false
            WidgetStyleConfig.COLOR_DARK -> true
            else -> isSystemDark
        }
        return resolveForScheme(norm, heroColorKey, forceDark = effectiveDark)
    }

    fun resolveForScheme(
        style: WidgetStyleConfig,
        heroColorKey: String?,
        forceDark: Boolean
    ): WidgetResolvedPalette {
        val norm = style.normalized()
        val pending = if (forceDark) 0xFFFBBF24.toInt() else 0xFFD97706.toInt()
        val running = if (forceDark) 0xFF4ADE80.toInt() else 0xFF16A34A.toInt()
        val unread = if (forceDark) 0xFF60A5FA.toInt() else 0xFF2563EB.toInt()

        return when (norm.surfaceStyle) {
            WidgetStyleConfig.SURFACE_TINTED -> {
                val accentArgb = resolveAccentArgb(heroColorKey, forceDark)
                if (forceDark) {
                    WidgetResolvedPalette(
                        cardBgArgb = blendArgb(0xFF16161A.toInt(), accentArgb, 0.16f),
                        tileBgArgb = blendArgb(0xFF1E1E24.toInt(), accentArgb, 0.24f),
                        borderArgb = withAlpha(accentArgb, 0x3D),
                        hairlineArgb = withAlpha(accentArgb, 0x2E),
                        textPrimaryArgb = 0xFFF5F5F7.toInt(),
                        textSecondaryArgb = 0xFFB4B4BE.toInt(),
                        textMutedArgb = 0xFF848490.toInt(),
                        pendingArgb = pending,
                        runningArgb = running,
                        unreadArgb = unread,
                        isDark = true
                    )
                } else {
                    WidgetResolvedPalette(
                        cardBgArgb = blendArgb(0xFFFFFFFF.toInt(), accentArgb, 0.10f),
                        tileBgArgb = blendArgb(0xFFFFFFFF.toInt(), accentArgb, 0.16f),
                        borderArgb = withAlpha(accentArgb, 0x2E),
                        hairlineArgb = withAlpha(accentArgb, 0x24),
                        textPrimaryArgb = 0xFF141414.toInt(),
                        textSecondaryArgb = 0xFF55555C.toInt(),
                        textMutedArgb = 0xFF7A7A84.toInt(),
                        pendingArgb = pending,
                        runningArgb = running,
                        unreadArgb = unread,
                        isDark = false
                    )
                }
            }
            WidgetStyleConfig.SURFACE_MONOCHROME -> {
                if (forceDark) {
                    WidgetResolvedPalette(
                        cardBgArgb = 0xFF0B0B0D.toInt(),
                        tileBgArgb = 0xFF18181C.toInt(),
                        borderArgb = 0x22FFFFFF.toInt(),
                        hairlineArgb = 0x1AFFFFFF.toInt(),
                        textPrimaryArgb = 0xFFFAFAFA.toInt(),
                        textSecondaryArgb = 0xFF9C9CA4.toInt(),
                        textMutedArgb = 0xFF6B6B73.toInt(),
                        pendingArgb = pending,
                        runningArgb = running,
                        unreadArgb = unread,
                        isDark = true
                    )
                } else {
                    WidgetResolvedPalette(
                        cardBgArgb = 0xFFF7F6F2.toInt(),
                        tileBgArgb = 0xFFECEAE3.toInt(),
                        borderArgb = 0x1A000000.toInt(),
                        hairlineArgb = 0x14000000.toInt(),
                        textPrimaryArgb = 0xFF0F0F10.toInt(),
                        textSecondaryArgb = 0xFF575550.toInt(),
                        textMutedArgb = 0xFF86827B.toInt(),
                        pendingArgb = pending,
                        runningArgb = running,
                        unreadArgb = unread,
                        isDark = false
                    )
                }
            }
            else -> {
                if (forceDark) {
                    WidgetResolvedPalette(
                        cardBgArgb = 0xFF1E1E22.toInt(),
                        tileBgArgb = 0xFF2C2C32.toInt(),
                        borderArgb = 0x14FFFFFF.toInt(),
                        hairlineArgb = 0x18FFFFFF.toInt(),
                        textPrimaryArgb = 0xFFF5F5F7.toInt(),
                        textSecondaryArgb = 0xFFA1A1AA.toInt(),
                        textMutedArgb = 0xFF71717A.toInt(),
                        pendingArgb = pending,
                        runningArgb = running,
                        unreadArgb = unread,
                        isDark = true
                    )
                } else {
                    WidgetResolvedPalette(
                        cardBgArgb = 0xFFFFFFFF.toInt(),
                        tileBgArgb = 0xFFF2F2F7.toInt(),
                        borderArgb = 0x10000000.toInt(),
                        hairlineArgb = 0x14000000.toInt(),
                        textPrimaryArgb = 0xFF141414.toInt(),
                        textSecondaryArgb = 0xFF6E6E73.toInt(),
                        textMutedArgb = 0xFF8E8E93.toInt(),
                        pendingArgb = pending,
                        runningArgb = running,
                        unreadArgb = unread,
                        isDark = false
                    )
                }
            }
        }
    }

    fun resolveAccentArgb(heroColorKey: String?, isDark: Boolean): Int {
        val canonical = AvatarHelpers.canonicalColorId(heroColorKey) ?: "blue"
        if (canonical == "black") {
            return if (isDark) 0xFF64748B.toInt() else 0xFF4A5568.toInt()
        }
        val swatch = AvatarHelpers.allPalette.firstOrNull { it.id == canonical }
        return if (swatch != null) {
            (if (isDark) swatch.darkColor else swatch.color).toArgb()
        } else {
            if (isDark) 0xFF2A92FE.toInt() else 0xFF1084FE.toInt()
        }
    }

    fun blendArgb(baseArgb: Int, tintArgb: Int, ratio: Float): Int {
        val t = ratio.coerceIn(0f, 1f)
        val br = (baseArgb ushr 16) and 0xFF
        val bg = (baseArgb ushr 8) and 0xFF
        val bb = baseArgb and 0xFF
        val tr = (tintArgb ushr 16) and 0xFF
        val tg = (tintArgb ushr 8) and 0xFF
        val tb = tintArgb and 0xFF
        val r = (br + (tr - br) * t).roundToInt().coerceIn(0, 255)
        val g = (bg + (tg - bg) * t).roundToInt().coerceIn(0, 255)
        val b = (bb + (tb - bb) * t).roundToInt().coerceIn(0, 255)
        return (0xFF shl 24) or (r shl 16) or (g shl 8) or b
    }

    private fun withAlpha(argb: Int, alpha: Int): Int {
        return ((alpha.coerceIn(0, 255)) shl 24) or (argb and 0x00FFFFFF)
    }

    fun samplePreviewSnapshot(isZh: Boolean): WidgetDeckSnapshot {
        val items = listOf(
            WidgetDeckItem(
                agentId = "pixel",
                name = "Pixel",
                avatarShape = "cloud",
                avatarColor = "violet",
                tier = "running",
                statusKind = "running",
                reasonCode = "running",
                reasonLabelZh = "进行中 2/4",
                reasonLabelEn = "Running 2/4",
                preview = if (isZh) "正在整理本周发布日志并校验多端构建状态。" else "Drafting release notes and verifying mobile builds.",
                score = 780.0,
                relevanceScore = 85.0,
                progress = WidgetDeckProgress(done = 2, total = 4, currentStep = if (isZh) "正在整理发布日志…" else "Drafting release notes…"),
                voiceEnabled = true,
                deepLink = "rokbot-local://agent/pixel?from=widget",
                voiceDeepLink = "rokbot-local://agent/pixel?voice=1&from=widget"
            ),
            WidgetDeckItem(
                agentId = "nova",
                name = "Nova",
                avatarShape = "blob",
                avatarColor = "blue",
                tier = "unread",
                statusKind = "unread",
                reasonCode = "unread",
                reasonLabelZh = "2 条未读",
                reasonLabelEn = "2 unread",
                preview = if (isZh) "杭州午后转小雨，已提前提醒。" else "Light rain expected this afternoon.",
                score = 570.0,
                relevanceScore = 72.0,
                unreadCount = 2,
                voiceEnabled = true,
                deepLink = "rokbot-local://agent/nova?from=widget",
                voiceDeepLink = "rokbot-local://agent/nova?voice=1&from=widget"
            ),
            WidgetDeckItem(
                agentId = "scout",
                name = "Scout",
                avatarShape = "hex",
                avatarColor = "green",
                tier = "scene",
                statusKind = "idle",
                reasonCode = "routine_soon",
                reasonLabelZh = "即将运行",
                reasonLabelEn = "Up next",
                preview = if (isZh) "每日简报将在 20 分钟后触发。" else "Daily briefing starts in 20 min.",
                score = 390.0,
                relevanceScore = 45.0,
                voiceEnabled = true,
                deepLink = "rokbot-local://agent/scout?from=widget",
                voiceDeepLink = "rokbot-local://agent/scout?voice=1&from=widget"
            ),
            WidgetDeckItem(
                agentId = "echo",
                name = "Echo",
                avatarShape = "heart",
                avatarColor = "magenta",
                tier = "frequent",
                statusKind = "idle",
                reasonCode = "pinned",
                reasonLabelZh = "常用",
                reasonLabelEn = "Pinned",
                preview = if (isZh) "睡前想练习 3 分钟口语吗？" else "Ready for a quick speaking warmup?",
                score = 160.0,
                relevanceScore = 25.0,
                voiceEnabled = true,
                deepLink = "rokbot-local://agent/echo?from=widget",
                voiceDeepLink = "rokbot-local://agent/echo?voice=1&from=widget"
            )
        )
        return WidgetDeckSnapshot(
            ok = true,
            v = 1,
            isPaired = true,
            counts = WidgetDeckCounts(total = 4, attention = 0, running = 1, unread = 1),
            hero = items.first(),
            quickJump = items.drop(1).take(3),
            items = items
        )
    }
}
