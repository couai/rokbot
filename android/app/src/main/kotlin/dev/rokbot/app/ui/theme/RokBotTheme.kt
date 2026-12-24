package dev.rokbot.app.ui.theme

import android.app.Activity
import android.graphics.drawable.ColorDrawable
import android.os.Build
import android.provider.Settings
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.text.PlatformTextStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import androidx.core.view.WindowCompat
import dev.rokbot.app.ui.components.BotHues
import dev.rokbot.app.ui.components.BotTint
import dev.rokbot.app.ui.components.LocalBotTint
import dev.rokbot.design.tokens.DarkRokBotColors
import dev.rokbot.design.tokens.LightRokBotColors
import dev.rokbot.design.tokens.LocalRokBotColors
import dev.rokbot.design.tokens.RokBotColors
import dev.rokbot.design.tokens.RokBotType
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

val LocalReducedMotion = staticCompositionLocalOf { false }
val LocalPluginThemeTokens = staticCompositionLocalOf<Map<String, String>> { emptyMap() }

object PluginThemeTokenBridge {
    private val _tokens = MutableStateFlow<Map<String, String>>(emptyMap())
    val tokens: StateFlow<Map<String, String>> = _tokens.asStateFlow()

    fun update(next: Map<String, String>) {
        if (_tokens.value != next) {
            _tokens.value = next
        }
    }

    fun clear() {
        if (_tokens.value.isNotEmpty()) {
            _tokens.value = emptyMap()
        }
    }
}

internal fun parseHexColorOrNull(raw: String?): Color? {
    val clean = raw?.trim()?.removePrefix("#") ?: return null
    if (clean.isEmpty()) return null
    return runCatching {
        when (clean.length) {
            3 -> {
                val r = clean[0].toString().repeat(2).toInt(16)
                val g = clean[1].toString().repeat(2).toInt(16)
                val b = clean[2].toString().repeat(2).toInt(16)
                Color(r, g, b)
            }
            6 -> {
                val rgb = clean.toLong(16)
                Color(0xFF000000L or rgb)
            }
            8 -> {
                val argb = clean.toLong(16)
                Color(argb)
            }
            else -> null
        }
    }.getOrNull()
}

internal fun applyPluginThemeTokens(
    base: RokBotColors,
    tokens: Map<String, String>,
    isDark: Boolean
): RokBotColors {
    if (tokens.isEmpty()) return base
    val accentColor = parseHexColorOrNull(tokens["--rok-blue-accent"])
        ?: parseHexColorOrNull(tokens["accentHex"])
        ?: parseHexColorOrNull(tokens["--rok-accent"])
    val paperColor = parseHexColorOrNull(tokens["--rok-bg-paper"])
        ?.takeIf { c ->
            val lum = c.luminance()
            if (isDark) lum < 0.25f else lum > 0.65f
        }
    return base.copy(
        blueAccent = accentColor ?: base.blueAccent,
        pendingAccent = accentColor ?: base.pendingAccent,
        bgPaper = paperColor ?: base.bgPaper
    )
}

const val MAX_ROKBOT_FONT_SCALE: Float = 1.353f

fun clamrokbotDensity(density: Density): Density {
    val capped = minOf(density.fontScale, MAX_ROKBOT_FONT_SCALE)
    return if (capped == density.fontScale) density else Density(density = density.density, fontScale = capped)
}

@Immutable
data class SandPaletteTokens(
    val isDark: Boolean,
    val paper: Color,
    val chrome: Color,
    val bgCard: Color,
    val quaternaryFill: Color,
    val strokeSoft: Color,
    val textTertiary: Color,
    val userBubbleMonochrome: Color,
    val blueAccent: Color,
    val surfaceSidebar: Color = LightRokBotColors.surfaceSidebar,
    val surfaceChrome: Color = LightRokBotColors.surfaceChrome,
    val surfacePane: Color = LightRokBotColors.surfacePane,
    val surfaceElevated: Color = LightRokBotColors.surfaceElevated,
    val hairlineRing: Color = LightRokBotColors.hairlineRing,
    val hairlineStrong: Color = LightRokBotColors.hairlineStrong,
    val specularSheen: Color = LightRokBotColors.specularSheen,
    val specularRim: Color = LightRokBotColors.specularRim,
    val bgCardOpaque: Color = LightRokBotColors.bgCardOpaque,
    val linkText: Color = LightRokBotColors.linkText,
    val liftDim: Color = LightRokBotColors.liftDim,
    val semanticRed: Color = LightRokBotColors.semanticRed,
    val semanticGreen: Color = LightRokBotColors.semanticGreen,
    val semanticBlue: Color = LightRokBotColors.semanticBlue,
    val semanticAmber: Color = LightRokBotColors.semanticAmber,
    val semanticPurple: Color = LightRokBotColors.semanticPurple
)

val LightSandPaletteTokens = SandPaletteTokens(
    isDark = false,
    paper = LightRokBotColors.bgPaper,
    chrome = Color(0xFFF7F7F7),
    bgCard = Color(0x0B101000), // #1010000B (CSS RRGGBBAA)
    quaternaryFill = Color(0x14747480), // #74748014
    strokeSoft = LightRokBotColors.hairlineRing,
    textTertiary = Color(0x73141414),
    userBubbleMonochrome = Color(0xFF0B0B0B),
    blueAccent = LightRokBotColors.linkText,
    surfaceSidebar = LightRokBotColors.surfaceSidebar,
    surfaceChrome = LightRokBotColors.surfaceChrome,
    surfacePane = LightRokBotColors.surfacePane,
    surfaceElevated = LightRokBotColors.surfaceElevated,
    hairlineRing = LightRokBotColors.hairlineRing,
    hairlineStrong = LightRokBotColors.hairlineStrong,
    specularSheen = LightRokBotColors.specularSheen,
    specularRim = LightRokBotColors.specularRim,
    bgCardOpaque = LightRokBotColors.bgCardOpaque,
    linkText = LightRokBotColors.linkText,
    liftDim = LightRokBotColors.liftDim,
    semanticRed = LightRokBotColors.semanticRed,
    semanticGreen = LightRokBotColors.semanticGreen,
    semanticBlue = LightRokBotColors.semanticBlue,
    semanticAmber = LightRokBotColors.semanticAmber,
    semanticPurple = LightRokBotColors.semanticPurple
)

val DarkSandPaletteTokens = SandPaletteTokens(
    isDark = true,
    paper = DarkRokBotColors.bgPaper,
    chrome = Color(0xFF1E1E1E),
    bgCard = Color(0x0EF7EAEA), // #F7EAEA0E (CSS RRGGBBAA)
    quaternaryFill = Color(0x2E767680), // #7676802E
    strokeSoft = Color(0x1AFFFFFF),
    textTertiary = Color(0x73F5F5F7),
    userBubbleMonochrome = Color(0xFF5C5C5C),
    blueAccent = Color(0xFF006CEB),
    surfaceSidebar = DarkRokBotColors.surfaceSidebar,
    surfaceChrome = DarkRokBotColors.surfaceChrome,
    surfacePane = DarkRokBotColors.surfacePane,
    surfaceElevated = DarkRokBotColors.surfaceElevated,
    hairlineRing = DarkRokBotColors.hairlineRing,
    hairlineStrong = DarkRokBotColors.hairlineStrong,
    specularSheen = DarkRokBotColors.specularSheen,
    specularRim = DarkRokBotColors.specularRim,
    bgCardOpaque = DarkRokBotColors.bgCardOpaque,
    linkText = DarkRokBotColors.linkText,
    liftDim = DarkRokBotColors.liftDim,
    semanticRed = DarkRokBotColors.semanticRed,
    semanticGreen = DarkRokBotColors.semanticGreen,
    semanticBlue = DarkRokBotColors.semanticBlue,
    semanticAmber = DarkRokBotColors.semanticAmber,
    semanticPurple = DarkRokBotColors.semanticPurple
)

val SandLightColors: RokBotColors = LightRokBotColors.copy(
    bgPaper = Color(0xFFFCFCFC),
    bgHeader = Color(0xFFF7F7F7),
    blueAccent = Color(0xFF006CEB),
    pendingAccent = Color(0xFF006CEB),
    userBubble = Color(0xFF0B0B0B),
    userBubbleText = Color(0xFFFFFFFF),
    assistantBubble = Color(0xFFF2F2F0)
)

val SandDarkColors: RokBotColors = DarkRokBotColors.copy(
    bgPaper = Color(0xFF141414),
    bgHeader = Color(0xFF1E1E1E),
    blueAccent = Color(0xFF006CEB),
    pendingAccent = Color(0xFF006CEB),
    userBubble = Color(0xFF5C5C5C),
    userBubbleText = Color(0xFFFFFFFF),
    assistantBubble = Color(0xFF212020)
)

object SandTypeScale {
    @Suppress("DEPRECATION")
    private val noFontPad = PlatformTextStyle(includeFontPadding = false)

    val titleLarge: TextStyle = TextStyle(
        fontSize = RokBotType.headerTitleSize,
        lineHeight = 25.sp,
        fontWeight = RokBotType.headerTitleWeight,
        letterSpacing = 0.01.em,
        platformStyle = noFontPad
    )

    val titleMedium: TextStyle = TextStyle(
        fontSize = RokBotType.listTitleSize,
        lineHeight = 22.sp,
        fontWeight = RokBotType.listTitleWeight,
        letterSpacing = 0.01.em,
        platformStyle = noFontPad
    )

    val bodyLarge: TextStyle = TextStyle(
        fontSize = 17.sp,
        lineHeight = 24.sp,
        fontWeight = FontWeight.Normal,
        letterSpacing = 0.01.em,
        platformStyle = noFontPad
    )

    val bodyMedium: TextStyle = TextStyle(
        fontSize = RokBotType.listPreviewSize,
        lineHeight = 20.sp,
        fontWeight = RokBotType.listPreviewWeight,
        letterSpacing = 0.01.em,
        platformStyle = noFontPad
    )

    val chip: TextStyle = TextStyle(
        fontSize = 13.sp,
        lineHeight = 18.sp,
        fontWeight = FontWeight.Medium,
        letterSpacing = 0.01.em,
        platformStyle = noFontPad
    )

    val labelMedium: TextStyle = TextStyle(
        fontSize = RokBotType.sectionLabelSize,
        lineHeight = 16.sp,
        fontWeight = RokBotType.sectionLabelWeight,
        letterSpacing = 0.01.em,
        platformStyle = noFontPad
    )

    val labelSmall: TextStyle = TextStyle(
        fontSize = RokBotType.timestampSize,
        lineHeight = 16.sp,
        fontWeight = RokBotType.timestampWeight,
        letterSpacing = 0.01.em,
        platformStyle = noFontPad
    )

    fun body(color: Color): TextStyle = bodyLarge.copy(color = color)
    fun title(color: Color): TextStyle = titleMedium.copy(color = color)
    fun headerTitle(color: Color): TextStyle = titleLarge.copy(color = color)
    fun chip(color: Color): TextStyle = chip.copy(color = color)
}

object SandChatType {
    @Suppress("DEPRECATION")
    private val noFontPad = PlatformTextStyle(includeFontPadding = false)

    fun body(color: Color): TextStyle = SandTypeScale.body(color)

    fun h1ToH3(color: Color): TextStyle = TextStyle(
        color = color,
        fontSize = 20.sp,
        lineHeight = 25.sp,
        fontWeight = FontWeight.SemiBold,
        letterSpacing = 0.01.em,
        platformStyle = noFontPad
    )

    fun h4(color: Color): TextStyle = TextStyle(
        color = color,
        fontSize = 17.sp,
        lineHeight = 24.sp,
        fontWeight = FontWeight.SemiBold,
        letterSpacing = 0.01.em,
        platformStyle = noFontPad
    )

    fun h5ToH6(color: Color): TextStyle = TextStyle(
        color = color,
        fontSize = 15.sp,
        lineHeight = 24.sp,
        fontWeight = FontWeight.SemiBold,
        letterSpacing = 0.01.em,
        platformStyle = noFontPad
    )

    fun codeBlock(color: Color): TextStyle = TextStyle(
        color = color,
        fontSize = 14.sp,
        lineHeight = 20.sp,
        fontFamily = FontFamily.Monospace,
        platformStyle = noFontPad
    )
}

val LocalSandTokens = staticCompositionLocalOf { LightSandPaletteTokens }
val RokBotSandTokens: SandPaletteTokens
    @Composable get() = LocalSandTokens.current

val RokBotPalette: RokBotColors
    @Composable get() = LocalRokBotColors.current

@Composable
fun RokBotTheme(
    appearance: String = "auto",
    themeTokens: Map<String, String>? = null,
    content: @Composable () -> Unit
) {
    val systemDark = isSystemInDarkTheme()
    val isDark = when (appearance.lowercase()) {
        "dark" -> true
        "light" -> false
        else -> systemDark
    }
    val bridgeTokens by PluginThemeTokenBridge.tokens.collectAsState()
    val effectiveTokens = remember(bridgeTokens, themeTokens) {
        if (themeTokens.isNullOrEmpty()) bridgeTokens else bridgeTokens + themeTokens
    }
    val baseColors = if (isDark) SandDarkColors else SandLightColors
    val colors = remember(baseColors, effectiveTokens, isDark) {
        applyPluginThemeTokens(baseColors, effectiveTokens, isDark)
    }
    val sandTokens = remember(isDark, colors.blueAccent, colors.bgPaper) {
        val baseSand = if (isDark) DarkSandPaletteTokens else LightSandPaletteTokens
        baseSand.copy(paper = colors.bgPaper, blueAccent = colors.blueAccent)
    }
    val context = LocalContext.current
    val reducedMotion = remember(context) {
        try {
            Settings.Global.getFloat(
                context.contentResolver,
                Settings.Global.ANIMATOR_DURATION_SCALE,
                1f
            ) == 0f
        } catch (_: Throwable) {
            false
        }
    }

    val m3Scheme = if (isDark) {
        darkColorScheme(
            primary = colors.accent,
            onPrimary = colors.accentText,
            secondary = colors.blueAccent,
            onSecondary = colors.userBubbleText,
            background = colors.bgPaper,
            onBackground = colors.textPrimary,
            surface = colors.bgCard,
            onSurface = colors.textPrimary,
            surfaceVariant = colors.bgSurface2,
            onSurfaceVariant = colors.textSecondary,
            outline = colors.border,
            error = colors.danger
        )
    } else {
        lightColorScheme(
            primary = colors.accent,
            onPrimary = colors.accentText,
            secondary = colors.blueAccent,
            onSecondary = colors.userBubbleText,
            background = colors.bgPaper,
            onBackground = colors.textPrimary,
            surface = colors.bgCard,
            onSurface = colors.textPrimary,
            surfaceVariant = colors.bgSurface2,
            onSurfaceVariant = colors.textSecondary,
            outline = colors.border,
            error = colors.danger
        )
    }

    val m3Typography = remember { buildRokBotMaterialTypography() }

    val view = LocalView.current
    if (!view.isInEditMode) {
        val paperColor = colors.bgPaper.toArgb()
        LaunchedEffect(isDark, paperColor) {
            val activity = view.context as? Activity ?: return@LaunchedEffect
            val window = activity.window ?: return@LaunchedEffect
            window.setBackgroundDrawable(ColorDrawable(paperColor))
            window.decorView.setBackgroundColor(paperColor)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                window.isStatusBarContrastEnforced = false
                window.isNavigationBarContrastEnforced = false
            }
            if (activity is ComponentActivity) {
                val barStyle = if (isDark) {
                    SystemBarStyle.dark(android.graphics.Color.TRANSPARENT)
                } else {
                    SystemBarStyle.light(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT)
                }
                activity.enableEdgeToEdge(statusBarStyle = barStyle, navigationBarStyle = barStyle)
            }
            val insetsController = WindowCompat.getInsetsController(window, view)
            insetsController.isAppearanceLightStatusBars = !isDark
            insetsController.isAppearanceLightNavigationBars = !isDark
        }
    }

    val defaultTint = remember(isDark) {
        val pair = BotHues.forHue("blue", isDark)
        BotTint(
            hueId = pair.id,
            strong = pair.strong,
            onSolid = pair.onSolid,
            pale = pair.pale,
            enabled = false
        )
    }

    val currentDensity = LocalDensity.current
    val clampedDensity = remember(currentDensity) { clamrokbotDensity(currentDensity) }

    CompositionLocalProvider(
        LocalDensity provides clampedDensity,
        LocalRokBotColors provides colors,
        LocalSandTokens provides sandTokens,
        LocalReducedMotion provides reducedMotion,
        LocalBotTint provides defaultTint,
        LocalPluginThemeTokens provides effectiveTokens
    ) {
        MaterialTheme(
            colorScheme = m3Scheme,
            typography = m3Typography,
            content = content
        )
    }
}

/**
 * Material3 Typography with `.sp` letterSpacing across all slots so Material3 components
 * (e.g. OutlinedTextField floating-label `lerp(bodyLarge, bodySmall)`) never throw Em/Sp mismatch.
 */
internal fun buildRokBotMaterialTypography(): Typography = Typography(
    titleLarge = SandTypeScale.titleLarge.copy(letterSpacing = 0.19.sp),
    titleMedium = SandTypeScale.titleMedium.copy(letterSpacing = 0.16.sp),
    bodyLarge = SandTypeScale.bodyLarge.copy(
        fontSize = RokBotType.navRowSize,
        fontWeight = RokBotType.navRowWeight,
        letterSpacing = 0.16.sp
    ),
    bodyMedium = SandTypeScale.bodyMedium.copy(letterSpacing = 0.14.sp),
    bodySmall = SandTypeScale.labelSmall.copy(letterSpacing = 0.12.sp),
    labelLarge = SandTypeScale.bodyMedium.copy(letterSpacing = 0.14.sp),
    labelMedium = SandTypeScale.labelMedium.copy(letterSpacing = 0.13.sp),
    labelSmall = SandTypeScale.labelSmall.copy(letterSpacing = 0.12.sp)
)
