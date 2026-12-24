package dev.rokbot.app.ui.components

import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.ui.theme.AvatarHelpers
import dev.rokbot.app.ui.theme.RokBotPalette
import java.util.Locale
import kotlin.math.abs

/**
 * Perceptually balanced light/dark accent tokens for a single Bot hue.
 *
 * - [strong]: solid fill for user bubbles, composer send CTA, active reaction ring, and voice dock accent.
 * - [onSolid]: high-contrast ink guaranteed >= 4.5:1 WCAG AA contrast against [strong].
 * - [pale]: subtle tinted fill for secondary surfaces, active reaction chips, and group author fills.
 */
@Immutable
data class BotHuePair(
    val id: String,
    val strong: Color,
    val onSolid: Color,
    val pale: Color
)

@Immutable
data class BotTint(
    val hueId: String,
    val strong: Color,
    val onSolid: Color,
    val pale: Color,
    val enabled: Boolean
)

/**
 * Curated 10-hue palette for `botColorInChat`, `BotTintScope` (1:1 chats), and `AuthorTintScope`
 * (per-speaker attribution in Group Chats).
 */
object BotHues {
    val hueOrder: List<String> = listOf(
        "gray", "blue", "red", "orange", "yellow", "green", "cyan", "purple", "magenta", "brown"
    )

    val lightPalette: Map<String, BotHuePair> = mapOf(
        "gray" to BotHuePair(
            id = "gray",
            strong = Color(0xFF4B5563),
            onSolid = Color.White,
            pale = Color(0x184B5563)
        ),
        "blue" to BotHuePair(
            id = "blue",
            strong = Color(0xFF0070E0),
            onSolid = Color.White,
            pale = Color(0x1A1084FE)
        ),
        "red" to BotHuePair(
            id = "red",
            strong = Color(0xFFD91E36),
            onSolid = Color.White,
            pale = Color(0x1AFF263C)
        ),
        "orange" to BotHuePair(
            id = "orange",
            strong = Color(0xFFC84E00),
            onSolid = Color.White,
            pale = Color(0x1AFF6700)
        ),
        "yellow" to BotHuePair(
            id = "yellow",
            strong = Color(0xFFE5A100),
            onSolid = Color(0xFF111111),
            pale = Color(0x22FF9800)
        ),
        "green" to BotHuePair(
            id = "green",
            strong = Color(0xFF00864B),
            onSolid = Color.White,
            pale = Color(0x1A00C972)
        ),
        "cyan" to BotHuePair(
            id = "cyan",
            strong = Color(0xFF007D70),
            onSolid = Color.White,
            pale = Color(0x1A00BCA6)
        ),
        "purple" to BotHuePair(
            id = "purple",
            strong = Color(0xFF6D39E8),
            onSolid = Color.White,
            pale = Color(0x1A9159FE)
        ),
        "magenta" to BotHuePair(
            id = "magenta",
            strong = Color(0xFFC91873),
            onSolid = Color.White,
            pale = Color(0x1AFF309B)
        ),
        "brown" to BotHuePair(
            id = "brown",
            strong = Color(0xFF7A4F28),
            onSolid = Color.White,
            pale = Color(0x1A936439)
        )
    )

    val darkPalette: Map<String, BotHuePair> = mapOf(
        "gray" to BotHuePair(
            id = "gray",
            strong = Color(0xFF9CA3AF),
            onSolid = Color(0xFF111111),
            pale = Color(0x269CA3AF)
        ),
        "blue" to BotHuePair(
            id = "blue",
            strong = Color(0xFF2A92FE),
            onSolid = Color(0xFF0A0A0C),
            pale = Color(0x262A92FE)
        ),
        "red" to BotHuePair(
            id = "red",
            strong = Color(0xFFFF4D61),
            onSolid = Color(0xFF0A0A0C),
            pale = Color(0x26FF3E51)
        ),
        "orange" to BotHuePair(
            id = "orange",
            strong = Color(0xFFFF8533),
            onSolid = Color(0xFF111111),
            pale = Color(0x26FF781C)
        ),
        "yellow" to BotHuePair(
            id = "yellow",
            strong = Color(0xFFFFC107),
            onSolid = Color(0xFF111111),
            pale = Color(0x26FFA31C)
        ),
        "green" to BotHuePair(
            id = "green",
            strong = Color(0xFF1AD982),
            onSolid = Color(0xFF0A0A0C),
            pale = Color(0x2600C972)
        ),
        "cyan" to BotHuePair(
            id = "cyan",
            strong = Color(0xFF22D3C0),
            onSolid = Color(0xFF0A0A0C),
            pale = Color(0x261CC3B0)
        ),
        "purple" to BotHuePair(
            id = "purple",
            strong = Color(0xFFA678FF),
            onSolid = Color(0xFF0A0A0C),
            pale = Color(0x269159FE)
        ),
        "magenta" to BotHuePair(
            id = "magenta",
            strong = Color(0xFFFF5CAE),
            onSolid = Color(0xFF0A0A0C),
            pale = Color(0x26FF47A6)
        ),
        "brown" to BotHuePair(
            id = "brown",
            strong = Color(0xFFC08E62),
            onSolid = Color(0xFF111111),
            pale = Color(0x26A27952)
        )
    )

    /**
     * Resolves an agent's raw `avatarColor` (named token, canonical hex, Tailwind hex, or custom RGB)
     * into one of the 10 curated hue IDs. Falls back deterministically on [fallbackAgentId].
     */
    fun resolveHueId(rawColor: String?, fallbackAgentId: String = ""): String {
        val canonical = AvatarHelpers.canonicalColorId(rawColor)
        if (canonical != null) {
            return when (canonical) {
                "violet" -> "purple"
                "lemon" -> "yellow"
                "black" -> "gray"
                in lightPalette -> canonical
                else -> "blue"
            }
        }
        val parsed = AvatarHelpers.parseColor(rawColor)
        if (parsed != null) {
            return nearestHueByRgb(parsed)
        }
        if (fallbackAgentId.isNotBlank()) {
            var hash = 0
            for (ch in fallbackAgentId) {
                hash = hash * 31 + ch.code
            }
            val chromatic = listOf("blue", "purple", "magenta", "orange", "green", "cyan", "red", "yellow", "brown")
            return chromatic[abs(hash) % chromatic.size]
        }
        return "blue"
    }

    fun forHue(hueId: String, isDark: Boolean): BotHuePair {
        val map = if (isDark) darkPalette else lightPalette
        val key = hueId.trim().lowercase(Locale.US).let {
            when (it) {
                "violet" -> "purple"
                "pink" -> "magenta"
                "teal" -> "cyan"
                "emerald" -> "green"
                "lemon" -> "yellow"
                "grey", "black" -> "gray"
                else -> it
            }
        }
        return map[key] ?: map.getValue("blue")
    }

    fun forColor(rawColor: String?, isDark: Boolean, fallbackAgentId: String = ""): BotHuePair {
        return forHue(resolveHueId(rawColor, fallbackAgentId), isDark)
    }

    fun forAgent(agent: AgentSummary?, isDark: Boolean): BotHuePair {
        if (agent == null) return forHue("blue", isDark)
        return forColor(agent.avatarColor, isDark, agent.id)
    }

    private fun nearestHueByRgb(color: Color): String {
        val r = color.red
        val g = color.green
        val b = color.blue
        val maxC = maxOf(r, g, b)
        val minC = minOf(r, g, b)
        val delta = maxC - minC
        val saturation = if (maxC == 0f) 0f else delta / maxC
        if (saturation < 0.16f || maxC < 0.14f) return "gray"
        val hueDeg = when {
            delta == 0f -> 0f
            maxC == r -> 60f * (((g - b) / delta) % 6f)
            maxC == g -> 60f * (((b - r) / delta) + 2f)
            else -> 60f * (((r - g) / delta) + 4f)
        }.let { if (it < 0f) it + 360f else it }

        if (hueDeg in 15f..42f && maxC < 0.68f) return "brown"
        return when {
            hueDeg < 14f || hueDeg >= 342f -> "red"
            hueDeg < 42f -> "orange"
            hueDeg < 70f -> "yellow"
            hueDeg < 160f -> "green"
            hueDeg < 198f -> "cyan"
            hueDeg < 252f -> "blue"
            hueDeg < 296f -> "purple"
            else -> "magenta"
        }
    }
}

val LocalBotTint = staticCompositionLocalOf {
    val pair = BotHues.lightPalette.getValue("blue")
    BotTint(
        hueId = pair.id,
        strong = pair.strong,
        onSolid = pair.onSolid,
        pale = pair.pale,
        enabled = false
    )
}

val LocalAuthorTint = staticCompositionLocalOf<BotTint?> { null }

/**
 * Provides [LocalBotTint] for 1:1 chat screens and voice call overlays.
 * Automatically disabled for Group chats (which use per-speaker [AuthorTintScope] instead).
 */
@Composable
fun BotTintScope(
    agent: AgentSummary?,
    enabled: Boolean,
    content: @Composable () -> Unit
) {
    val isDark = RokBotPalette.isDark
    val effectiveEnabled = enabled && agent != null && !agent.isGroup
    val tint = remember(agent?.id, agent?.avatarColor, effectiveEnabled, isDark) {
        val pair = BotHues.forAgent(agent, isDark)
        BotTint(
            hueId = pair.id,
            strong = pair.strong,
            onSolid = pair.onSolid,
            pale = pair.pale,
            enabled = effectiveEnabled
        )
    }
    CompositionLocalProvider(LocalBotTint provides tint, content = content)
}

/**
 * Provides [LocalAuthorTint] for each member Bot's bubble inside Group Chats so sender headers,
 * mention accents, and subtle author fills reflect each member Bot's distinct hue.
 */
@Composable
fun AuthorTintScope(
    speakerAgent: AgentSummary?,
    enabled: Boolean = true,
    content: @Composable () -> Unit
) {
    val isDark = RokBotPalette.isDark
    val tint = remember(speakerAgent?.id, speakerAgent?.avatarColor, enabled, isDark) {
        if (!enabled || speakerAgent == null) {
            null
        } else {
            val pair = BotHues.forAgent(speakerAgent, isDark)
            BotTint(
                hueId = pair.id,
                strong = pair.strong,
                onSolid = pair.onSolid,
                pale = pair.pale,
                enabled = true
            )
        }
    }
    CompositionLocalProvider(LocalAuthorTint provides tint, content = content)
}
