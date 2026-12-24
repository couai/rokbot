package dev.rokbot.app.ui.components

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.RokBotSandTokens
import dev.rokbot.design.tokens.RokBotRadius
import kotlinx.coroutines.delay
import java.util.UUID

enum class RokBotToastTone {
    INFO,
    SUCCESS,
    WARNING,
    ERROR
}

data class RokBotToastItem(
    val id: String = UUID.randomUUID().toString(),
    val message: String,
    val tone: RokBotToastTone = RokBotToastTone.INFO,
    val durationMs: Long = 2200L
)

@Stable
class RokBotToastController {
    var current by mutableStateOf<RokBotToastItem?>(null)
        private set

    fun show(
        message: String,
        tone: RokBotToastTone = RokBotToastTone.INFO,
        durationMs: Long = 2200L
    ) {
        val clean = message.trim()
        if (clean.isEmpty()) return
        current = RokBotToastItem(
            message = clean,
            tone = tone,
            durationMs = durationMs.coerceIn(900L, 6000L)
        )
    }

    fun dismiss(id: String? = null) {
        if (id == null || current?.id == id) {
            current = null
        }
    }
}

val LocalToastController = staticCompositionLocalOf<RokBotToastController?> { null }

/**
 * Global floating toast overlay mounted at the app root so in-app confirmations and errors
 * share one consistent, edge-to-edge-aware Sand toast surface.
 */
@Composable
fun ToastHost(
    controller: RokBotToastController,
    modifier: Modifier = Modifier
) {
    val active = controller.current
    val colors = RokBotPalette
    val sand = RokBotSandTokens

    LaunchedEffect(active?.id) {
        if (active != null) {
            delay(active.durationMs)
            controller.dismiss(active.id)
        }
    }

    Box(
        modifier = modifier
            .fillMaxSize()
            .statusBarsPadding()
            .padding(top = 12.dp, start = 20.dp, end = 20.dp),
        contentAlignment = Alignment.TopCenter
    ) {
        AnimatedVisibility(
            visible = active != null,
            enter = fadeIn(tween(180)) +
                scaleIn(initialScale = 0.92f, animationSpec = tween(180)) +
                slideInVertically(tween(180)) { -it / 2 },
            exit = fadeOut(tween(150)) +
                scaleOut(targetScale = 0.94f, animationSpec = tween(150)) +
                slideOutVertically(tween(150)) { -it / 2 }
        ) {
            active?.let { item ->
                val icon = when (item.tone) {
                    RokBotToastTone.SUCCESS -> Icons.Rounded.CheckCircle
                    RokBotToastTone.WARNING -> Icons.Rounded.WarningAmber
                    RokBotToastTone.ERROR -> Icons.Rounded.ErrorOutline
                    RokBotToastTone.INFO -> Icons.Rounded.Info
                }
                val toneColor: Color = when (item.tone) {
                    RokBotToastTone.SUCCESS -> sand.semanticGreen
                    RokBotToastTone.WARNING -> sand.semanticAmber
                    RokBotToastTone.ERROR -> sand.semanticRed
                    RokBotToastTone.INFO -> sand.semanticBlue
                }
                Surface(
                    onClick = { controller.dismiss(item.id) },
                    shape = SquircleShape(RokBotRadius.pill),
                    color = sand.surfaceElevated,
                    border = BorderStroke(1.dp, sand.hairlineStrong),
                    shadowElevation = 0.dp,
                    tonalElevation = 0.dp,
                    modifier = Modifier
                        .widthIn(max = 360.dp)
                        .rokBotSoftShadow(shapeRadiusDp = RokBotRadius.pill, offsetY = 4.dp, blurRadius = 18.dp, alpha = 0.12f)
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Icon(
                            imageVector = icon,
                            contentDescription = null,
                            tint = toneColor,
                            modifier = Modifier.size(18.dp)
                        )
                        Text(
                            text = item.message,
                            color = colors.textPrimary,
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
            }
        }
    }
}
