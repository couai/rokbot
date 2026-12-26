package dev.rokbot.app.ui.pairing

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowForward
import androidx.compose.material.icons.rounded.DarkMode
import androidx.compose.material.icons.rounded.LightMode
import androidx.compose.material.icons.rounded.Translate
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import android.os.Build
import androidx.compose.ui.draw.blur
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.ui.components.CircleIconButton
import dev.rokbot.app.ui.components.RokBotLivingAvatar
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.settings.LanguagePickerDialog
import dev.rokbot.app.ui.settings.friendlyLanguageLabel
import dev.rokbot.app.ui.theme.LocalReducedMotion
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.BotAvatarStyle
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlin.math.roundToInt

private data class FloatingMascotSpec(
    val id: String,
    val shapeKey: String,
    val color: Color,
    val xFrac: Float,
    val yFrac: Float,
    val sizeDp: Dp,
    val baseRotateDeg: Float,
    val driftXDp: Float,
    val driftYDp: Float,
    val swayDeg: Float,
    val durationMs: Int,
    val blurDp: Dp = 0.dp,
    val alpha: Float = 1f,
    val isHero: Boolean = false
)

// Concept A — Soft Atmospheric Light Orbital (7 diverse 3D organic mascots with depth of field)
private val FLOATING_MASCOT_SPECS = listOf(
    FloatingMascotSpec("m-hex", "hex", Color(0xFF94A3B8), xFrac = 0.43f, yFrac = 0.20f, sizeDp = 66.dp, baseRotateDeg = -8f, driftXDp = 4f, driftYDp = 6f, swayDeg = 2.0f, durationMs = 6400, blurDp = 1.6.dp, alpha = 0.88f),
    FloatingMascotSpec("m-star", "star", Color(0xFFF59E0B), xFrac = 0.20f, yFrac = 0.31f, sizeDp = 104.dp, baseRotateDeg = -10f, driftXDp = 6f, driftYDp = -5f, swayDeg = 2.2f, durationMs = 5600, alpha = 0.98f),
    FloatingMascotSpec("m-cloud", "cloud", Color(0xFFF97316), xFrac = 0.74f, yFrac = 0.285f, sizeDp = 114.dp, baseRotateDeg = 4f, driftXDp = -6f, driftYDp = 7f, swayDeg = -1.9f, durationMs = 6200, alpha = 1f),
    FloatingMascotSpec("m-square", "square", Color(0xFF8B5CF6), xFrac = 0.11f, yFrac = 0.525f, sizeDp = 82.dp, baseRotateDeg = -14f, driftXDp = 5f, driftYDp = 6f, swayDeg = -2.4f, durationMs = 5100, blurDp = 0.5.dp, alpha = 0.96f),
    FloatingMascotSpec("m-heart", "heart", Color(0xFFF43F5E), xFrac = 0.88f, yFrac = 0.455f, sizeDp = 84.dp, baseRotateDeg = 10f, driftXDp = -5f, driftYDp = 5f, swayDeg = 2.1f, durationMs = 5800, alpha = 0.98f),
    FloatingMascotSpec("m-teardrop", "teardrop", Color(0xFF14B8A6), xFrac = 0.26f, yFrac = 0.695f, sizeDp = 106.dp, baseRotateDeg = -6f, driftXDp = 6f, driftYDp = -6f, swayDeg = 1.8f, durationMs = 6500, alpha = 1f),
    FloatingMascotSpec("m-hero", "blob", Color(0xFF1D7AFC), xFrac = 0.73f, yFrac = 0.68f, sizeDp = 126.dp, baseRotateDeg = 6f, driftXDp = -7f, driftYDp = -5f, swayDeg = 1.7f, durationMs = 6900, alpha = 1f, isHero = true)
)

@Composable
fun WelcomeScreen(
    isDark: Boolean,
    isChinese: Boolean,
    currentLanguageKey: String,
    onGetStarted: () -> Unit,
    onToggleAppearance: () -> Unit,
    onSelectLanguage: (String) -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    val reducedMotion = LocalReducedMotion.current
    val density = LocalDensity.current
    var showLanguagePicker by remember { mutableStateOf(false) }

    val canvasBg = if (isDark) Color(0xFF111114) else Color(0xFFFCFCFC)
    val titleColor = if (isDark) Color(0xFFFAFAFA) else Color(0xFF0F172A)
    val subtitleColor = if (isDark) Color(0xFFA1A1AA) else Color(0xFF52525B)
    val footerColor = if (isDark) Color(0xFF71717A) else Color(0xFF94A3B8)
    val ctaBg = if (isDark) Color(0xFFFFFFFF) else Color(0xFF0B0B0B)
    val ctaText = if (isDark) Color(0xFF0A0A0A) else Color(0xFFFFFFFF)

    val introProgress = remember { Animatable(if (reducedMotion) 1f else 0f) }
    LaunchedEffect(reducedMotion) {
        if (reducedMotion) {
            introProgress.snapTo(1f)
        } else {
            introProgress.animateTo(
                targetValue = 1f,
                animationSpec = tween(
                    durationMillis = 460,
                    easing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)
                )
            )
        }
    }

    val driftTransition = rememberInfiniteTransition(label = "welcome_floating_mascots")
    val driftValues = FLOATING_MASCOT_SPECS.mapIndexed { idx, spec ->
        if (reducedMotion) {
            remember { androidx.compose.runtime.mutableFloatStateOf(0f) }
        } else {
            driftTransition.animateFloat(
                initialValue = -1f,
                targetValue = 1f,
                animationSpec = infiniteRepeatable(
                    animation = tween(
                        durationMillis = spec.durationMs,
                        easing = CubicBezierEasing(0.45f, 0.05f, 0.55f, 0.95f)
                    ),
                    repeatMode = RepeatMode.Reverse
                ),
                label = "mascot_drift_$idx"
            )
        }
    }

    val haloPulse = if (reducedMotion) {
        remember { androidx.compose.runtime.mutableFloatStateOf(1f) }
    } else {
        driftTransition.animateFloat(
            initialValue = 0.94f,
            targetValue = 1.06f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = 4200, easing = CubicBezierEasing(0.45f, 0.05f, 0.55f, 0.95f)),
                repeatMode = RepeatMode.Reverse
            ),
            label = "center_halo_pulse"
        )
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(canvasBg)
            .clipToBounds()
    ) {
        // Layer 1 (behind mascots): Sky-blue to lavender atmospheric radial mist (cobalt-indigo in dark)
        Box(
            modifier = Modifier
                .align(Alignment.Center)
                .size(370.dp)
                .graphicsLayer {
                    scaleX = haloPulse.value
                    scaleY = haloPulse.value
                }
                .background(
                    Brush.radialGradient(
                        colors = listOf(
                            Color(if (isDark) 0xFF2563EB else 0xFF38BDF8).copy(alpha = if (isDark) 0.18f else 0.14f),
                            Color(if (isDark) 0xFF7C3AED else 0xFFA78BFA).copy(alpha = if (isDark) 0.10f else 0.08f),
                            Color.Transparent
                        )
                    ),
                    CircleShape
                )
        )

        // Layer 2: Multi-scale glossy 3D organic RokBot mascots with hue-tinted ambient glow & depth of field
        BoxWithConstraints(modifier = Modifier.fillMaxSize()) {
            val widthPx = with(density) { maxWidth.toPx() }
            val heightPx = with(density) { maxHeight.toPx() }

            FLOATING_MASCOT_SPECS.forEachIndexed { idx, spec ->
                val wave = driftValues[idx].value
                val tilePx = with(density) { spec.sizeDp.toPx() }
                val dxPx = with(density) { (spec.driftXDp * wave).dp.toPx() }
                val dyPx = with(density) { (spec.driftYDp * (if (idx % 2 == 0) wave else -wave)).dp.toPx() }
                val centerX = widthPx * spec.xFrac
                val centerY = heightPx * spec.yFrac
                val depthBlurModifier = if (Build.VERSION.SDK_INT >= 31 && spec.blurDp > 0.dp) {
                    Modifier.blur(spec.blurDp)
                } else {
                    Modifier
                }

                Box(
                    contentAlignment = Alignment.Center,
                    modifier = Modifier
                        .size(spec.sizeDp)
                        .offset {
                            IntOffset(
                                x = (centerX - tilePx / 2f + dxPx).roundToInt(),
                                y = (centerY - tilePx / 2f + dyPx).roundToInt()
                            )
                        }
                        .alpha(spec.alpha * (0.35f + 0.65f * introProgress.value))
                        .graphicsLayer {
                            rotationZ = spec.baseRotateDeg + spec.swayDeg * wave
                        }
                        .then(depthBlurModifier)
                ) {
                    // Hue-tinted soft ambient shadow halo behind the 3D organic shape
                    Box(
                        modifier = Modifier
                            .size(spec.sizeDp * 1.18f)
                            .offset(y = spec.sizeDp * 0.08f)
                            .background(
                                Brush.radialGradient(
                                    colors = listOf(
                                        spec.color.copy(alpha = if (isDark) 0.30f else 0.22f),
                                        spec.color.copy(alpha = if (isDark) 0.09f else 0.06f),
                                        Color.Transparent
                                    )
                                ),
                                CircleShape
                            )
                    )
                    RokBotLivingAvatar(
                        id = spec.id,
                        style = BotAvatarStyle.orb,
                        shapeKey = spec.shapeKey,
                        baseColor = spec.color,
                        size = spec.sizeDp,
                        isActive = spec.isHero
                    )
                }
            }
        }

        // Layer 3: Foreground UI (top-right utility pills, dead-center editorial brand, bottom CTA + footer)
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .padding(horizontal = 24.dp, vertical = 12.dp),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.End,
                verticalAlignment = Alignment.CenterVertically
            ) {
                Surface(
                    onClick = {
                        haptics.tick()
                        showLanguagePicker = true
                    },
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = colors.bgCard.copy(alpha = 0.92f),
                    border = BorderStroke(RokBotSize.border, colors.border)
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                        modifier = Modifier.padding(horizontal = 13.dp, vertical = 8.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Translate,
                            contentDescription = tr("语言", "Language"),
                            tint = colors.textPrimary,
                            modifier = Modifier.size(14.dp)
                        )
                        Text(
                            text = friendlyLanguageLabel(currentLanguageKey),
                            color = colors.textPrimary,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis
                        )
                    }
                }
                if (showLanguagePicker) {
                    LanguagePickerDialog(
                        currentLangKey = currentLanguageKey,
                        onSelect = onSelectLanguage,
                        onDismiss = { showLanguagePicker = false }
                    )
                }
                Spacer(Modifier.width(8.dp))
                CircleIconButton(
                    icon = if (isDark) Icons.Rounded.DarkMode else Icons.Rounded.LightMode,
                    contentDescription = tr("切换外观", "Toggle theme"),
                    onClick = {
                        haptics.tick()
                        onToggleAppearance()
                    }
                )
            }

            Spacer(Modifier.weight(1f))

            Column(
                horizontalAlignment = Alignment.CenterHorizontally,
                modifier = Modifier
                    .alpha(introProgress.value)
                    .graphicsLayer {
                        translationY = (1f - introProgress.value) * 18f
                    }
                    .padding(horizontal = 12.dp)
            ) {
                Text(
                    text = "RokBot",
                    color = titleColor,
                    fontSize = 38.sp,
                    fontWeight = FontWeight.Bold,
                    letterSpacing = (-0.9).sp,
                    textAlign = TextAlign.Center
                )
                Spacer(Modifier.height(10.dp))
                Text(
                    text = tr(
                        "你的全天候私有 AI 团队\n真正替你把事情做完",
                        "Your team of always-on Bots\nthat finish the work"
                    ),
                    color = subtitleColor,
                    fontSize = 16.sp,
                    lineHeight = 23.sp,
                    textAlign = TextAlign.Center
                )
            }

            Spacer(Modifier.weight(1.08f))

            Button(
                onClick = {
                    haptics.confirm()
                    onGetStarted()
                },
                shape = RoundedCornerShape(RokBotRadius.pill),
                colors = ButtonDefaults.buttonColors(
                    containerColor = ctaBg,
                    contentColor = ctaText
                ),
                modifier = Modifier
                    .fillMaxWidth()
                    .height(52.dp)
            ) {
                Text(
                    text = tr("开始使用", "Connect to Host"),
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold
                )
                Spacer(Modifier.width(8.dp))
                Icon(
                    imageVector = Icons.AutoMirrored.Rounded.ArrowForward,
                    contentDescription = null,
                    modifier = Modifier.size(18.dp)
                )
            }

            Spacer(Modifier.height(12.dp))

            Text(
                text = tr(
                    "私有部署 · 数据与记忆完全掌握在自己手中",
                    "Self-hosted · Your data & memory stay in your control"
                ),
                color = footerColor,
                fontSize = 12.sp,
                lineHeight = 16.sp,
                textAlign = TextAlign.Center,
                modifier = Modifier.padding(bottom = 6.dp)
            )
        }
    }
}
