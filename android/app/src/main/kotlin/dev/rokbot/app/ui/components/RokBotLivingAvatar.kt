package dev.rokbot.app.ui.components

import android.graphics.Matrix
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.State
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Canvas as ComposeCanvas
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.asComposePath
import androidx.compose.ui.graphics.drawscope.CanvasDrawScope
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.clipPath
import androidx.compose.ui.graphics.drawscope.withTransform
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import dev.rokbot.app.ui.theme.AvatarHelpers
import dev.rokbot.app.ui.theme.LocalReducedMotion
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.design.tokens.BotAvatarStyle
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.nativeapp.RokBotAvatarShapes
import kotlinx.coroutines.launch
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.roundToInt
import kotlin.math.sin

enum class BotLivingState {
    IDLE,
    LISTENING,
    THINKING,
    WORKING,
    STREAMING,
    SEARCHING,
    WAITING,
    SPAWNING,
    BLOCKED,
    DROWSY,
    FINISHED,
    FAILED
}

private data class EyeMetrics(
    val scale: Float = 1f,
    val cx: Float = 50f,
    val cy: Float = 44f
)

private fun eyeMetricsForShape(shapeKey: String): EyeMetrics = when (shapeKey) {
    "cloud", "flower", "clover" -> EyeMetrics(scale = 0.90f, cx = 50f, cy = 48f)
    "hex" -> EyeMetrics(scale = 0.92f, cx = 50f, cy = 46f)
    "heart" -> EyeMetrics(scale = 0.88f, cx = 48f, cy = 42f)
    "star", "sparkle" -> EyeMetrics(scale = 0.80f, cx = 50f, cy = 48f)
    "tablet" -> EyeMetrics(scale = 0.95f, cx = 50f, cy = 45f)
    "wedge" -> EyeMetrics(scale = 0.86f, cx = 50f, cy = 52f)
    "house" -> EyeMetrics(scale = 0.90f, cx = 50f, cy = 52f)
    "teardrop" -> EyeMetrics(scale = 0.86f, cx = 50f, cy = 56f)
    "shield" -> EyeMetrics(scale = 0.90f, cx = 50f, cy = 44f)
    "gem" -> EyeMetrics(scale = 0.88f, cx = 50f, cy = 48f)
    "dome" -> EyeMetrics(scale = 0.92f, cx = 50f, cy = 52f)
    "leaf" -> EyeMetrics(scale = 0.86f, cx = 52f, cy = 48f)
    "egg" -> EyeMetrics(scale = 0.90f, cx = 50f, cy = 52f)
    else -> EyeMetrics(scale = 1.0f, cx = 50f, cy = 44f)
}

/**
 * Deterministic 260ms asymmetric blink envelope (`0..90ms` close, `90..260ms` open) over a
 * seed-shuffled multi-interval cycle so bots blink organically rather than in lockstep.
 */
internal fun computeIrregularBlink(id: String, cycleProgress: Float): Float {
    val seed = abs(id.hashCode())
    val offset = (seed % 997) / 997f
    val shifted = (cycleProgress + offset) % 1f
    // Two irregular blink windows across a 7.2s cycle (at ~0.34 and ~0.81)
    val cycleMs = 7200f
    val blinkMs = 260f
    val w1 = 0.34f + ((seed % 13) - 6) * 0.01f
    val w2 = 0.81f + (((seed / 17) % 11) - 5) * 0.01f
    val span = blinkMs / cycleMs
    fun envelope(center: Float): Float {
        val dt = shifted - center
        if (dt < 0f || dt > span) return 0f
        val local = dt / span // 0..1 over 260ms
        val closeFrac = 90f / 260f
        return if (local <= closeFrac) {
            (local / closeFrac).coerceIn(0f, 1f)
        } else {
            val openT = ((local - closeFrac) / (1f - closeFrac)).coerceIn(0f, 1f)
            // Smooth ease-out open
            (1f - openT * openT).coerceIn(0f, 1f)
        }
    }
    return maxOf(envelope(w1), envelope(w2))
}

/**
 * Pure Compose Canvas renderer for RokBot's 5 animated living Bot avatar styles,
 * with Fluid Orb (`orb`) as #1 official default.
 */
@Composable
fun RokBotLivingAvatar(
    id: String,
    style: BotAvatarStyle = BotAvatarStyle.defaultStyle,
    shapeKey: String = "blob",
    baseColor: Color = AvatarHelpers.colorFor(id),
    size: Dp = RokBotSize.listAvatar,
    isActive: Boolean = false,
    livingState: BotLivingState? = null,
    pokeTrigger: Int = 0,
    idleAnimated: Boolean = false,
    animateIdleOrb: Boolean = false,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val reducedMotion = LocalReducedMotion.current
    val isDark = colors.isDark
    val effectiveState = livingState ?: if (isActive) BotLivingState.WORKING else BotLivingState.IDLE
    val activeFlag = effectiveState != BotLivingState.IDLE && effectiveState != BotLivingState.DROWSY
    val shouldRunLoop = !reducedMotion && (effectiveState != BotLivingState.IDLE || idleAnimated || (animateIdleOrb && style == BotAvatarStyle.orb && size >= 16.dp))

    val cycleMs = when (effectiveState) {
        BotLivingState.IDLE -> 5700
        BotLivingState.DROWSY -> 7200
        BotLivingState.FINISHED -> 3600
        else -> 2240
    }

    val progressState: State<Float>? = if (shouldRunLoop) {
        val transition = rememberInfiniteTransition(label = "living_avatar_$id")
        transition.animateFloat(
            initialValue = 0f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = cycleMs, easing = LinearEasing),
                repeatMode = RepeatMode.Restart
            ),
            label = "norm"
        )
    } else {
        null
    }

    val pokeScale = if (pokeTrigger > 0) remember { Animatable(1f) } else null
    val pokeRotation = if (pokeTrigger > 0) remember { Animatable(0f) } else null
    val pokeOffsetY = if (pokeTrigger > 0) remember { Animatable(0f) } else null
    if (pokeTrigger > 0 && pokeScale != null && pokeRotation != null && pokeOffsetY != null) {
        LaunchedEffect(pokeTrigger) {
            if (!reducedMotion) {
                when (pokeTrigger % 3) {
                    0 -> {
                        pokeRotation.snapTo(0f)
                        launch {
                            pokeScale.snapTo(0.88f)
                            pokeScale.animateTo(1f, spring(dampingRatio = 0.62f, stiffness = 460f))
                        }
                        pokeRotation.animateTo(360f, spring(dampingRatio = 0.72f, stiffness = 340f))
                        pokeRotation.snapTo(0f)
                    }
                    1 -> {
                        pokeScale.snapTo(0.84f)
                        pokeOffsetY.snapTo(-0.16f)
                        launch { pokeScale.animateTo(1f, spring(dampingRatio = 0.50f, stiffness = 440f)) }
                        pokeOffsetY.animateTo(0f, spring(dampingRatio = 0.52f, stiffness = 420f))
                    }
                    else -> {
                        pokeOffsetY.snapTo(0.10f)
                        pokeRotation.snapTo(-8f)
                        launch { pokeOffsetY.animateTo(0f, spring(dampingRatio = 0.58f, stiffness = 460f)) }
                        pokeRotation.animateTo(0f, spring(dampingRatio = 0.60f, stiffness = 440f))
                    }
                }
            }
        }
    }

    val palette = remember(baseColor, isDark) { buildAvatarPalette(baseColor, isDark) }
    val normalizedShape = remember(shapeKey) { normalizeShapeKey(shapeKey) }
    val eyeColor = remember(baseColor) {
        if (baseColor.luminance() > 0.62f) Color(0xFF141414) else Color(0xFFFCFCFC)
    }

    Spacer(
        modifier = modifier
            .size(size)
            .drawWithCache {
                val s = this.size.minDimension
                val cachedBodyPath = if (s > 0f) {
                    buildShapePath(normalizedShape, s)
                } else null
                val bodyBrush = if (s > 0f) {
                    Brush.linearGradient(
                        colors = listOf(palette.top, palette.mid),
                        start = Offset(0f, 0f),
                        end = Offset(s, s)
                    )
                } else null
                val scratchStemPath = if (style == BotAvatarStyle.antenna) Path() else null
                val cachedStroke = if (s > 0f) {
                    Stroke(width = (1.2f * s / 100f))
                } else null
                val canUseIdleRaster = effectiveState == BotLivingState.IDLE && !shouldRunLoop && pokeTrigger == 0 && s > 0f
                val idleRaster = if (canUseIdleRaster) {
                    val sizePx = s.roundToInt().coerceIn(1, 512)
                    val cacheKey = "${style.name}|$normalizedShape|${baseColor.value}|$isDark|$sizePx"
                    val cached = synchronized(idleAvatarRasterCache) { idleAvatarRasterCache.get(cacheKey) }
                    cached ?: run {
                        val bmp = ImageBitmap(sizePx, sizePx)
                        val offscreen = CanvasDrawScope()
                        val drawSize = Size(sizePx.toFloat(), sizePx.toFloat())
                        val idlePhase = 0.15 * (2.0 * PI)
                        offscreen.draw(
                            density = this,
                            layoutDirection = layoutDirection,
                            canvas = ComposeCanvas(bmp),
                            size = drawSize
                        ) {
                            val ds = drawSize.minDimension
                            when (style) {
                                BotAvatarStyle.orb -> drawOrbStyle(
                                    s = ds,
                                    shapeKey = normalizedShape,
                                    t = idlePhase,
                                    blink = 0f,
                                    livingState = BotLivingState.IDLE,
                                    pal = palette,
                                    eyeColor = eyeColor,
                                    cachedPath = cachedBodyPath,
                                    cachedStroke = cachedStroke
                                )
                                BotAvatarStyle.official -> drawOfficialStyle(
                                    s = ds,
                                    shapeKey = normalizedShape,
                                    t = idlePhase,
                                    blink = 0f,
                                    livingState = BotLivingState.IDLE,
                                    pal = palette,
                                    eyeColor = eyeColor,
                                    cachedPath = cachedBodyPath,
                                    cachedStroke = cachedStroke
                                )
                                BotAvatarStyle.chassis -> drawChassisStyle(
                                    s = ds,
                                    shapeKey = normalizedShape,
                                    t = idlePhase,
                                    blink = 0f,
                                    isActive = false,
                                    livingState = BotLivingState.IDLE,
                                    pal = palette,
                                    isDark = isDark,
                                    eyeColor = eyeColor,
                                    cachedPath = cachedBodyPath,
                                    cachedBrush = bodyBrush
                                )
                                BotAvatarStyle.antenna -> drawAntennaStyle(ds, normalizedShape, idlePhase, 0f, false, palette, isDark, cachedBodyPath, bodyBrush, scratchStemPath)
                                BotAvatarStyle.visor -> drawVisorStyle(ds, normalizedShape, idlePhase, 0f, false, palette, isDark, cachedBodyPath)
                                BotAvatarStyle.pixel -> drawPixelStyle(ds, normalizedShape, idlePhase, 0f, false, palette, isDark, cachedBodyPath)
                            }
                        }
                        synchronized(idleAvatarRasterCache) { idleAvatarRasterCache.put(cacheKey, bmp) }
                        bmp
                    }
                } else null
                onDrawBehind {
                    if (s <= 0f) return@onDrawBehind
                    if (idleRaster != null) {
                        drawImage(image = idleRaster)
                        return@onDrawBehind
                    }
                    val cycleNorm = progressState?.value ?: 0.15f
                    val phase = cycleNorm * (2f * PI).toFloat()
                    val t = phase.toDouble()
                    val allowBlink = shouldRunLoop && (effectiveState != BotLivingState.IDLE || idleAnimated)
                    val blink = if (!allowBlink || (effectiveState != BotLivingState.IDLE && effectiveState != BotLivingState.LISTENING && effectiveState != BotLivingState.STREAMING)) {
                        0f
                    } else {
                        computeIrregularBlink(id, cycleNorm)
                    }
                    val py = pokeOffsetY?.value ?: 0f
                    val pr = pokeRotation?.value ?: 0f
                    val ps = pokeScale?.value ?: 1f
                    withTransform({
                        if (py != 0f) translate(left = 0f, top = py * s)
                        if (pr != 0f) rotate(degrees = pr, pivot = Offset(s / 2f, s / 2f))
                        if (ps != 1f) scale(scaleX = ps, scaleY = ps, pivot = Offset(s / 2f, s / 2f))
                    }) {
                        when (style) {
                            BotAvatarStyle.orb -> drawOrbStyle(
                                s = s,
                                shapeKey = normalizedShape,
                                t = t,
                                blink = blink,
                                livingState = effectiveState,
                                pal = palette,
                                eyeColor = eyeColor,
                                cachedPath = cachedBodyPath,
                                cachedStroke = cachedStroke
                            )
                            BotAvatarStyle.official -> drawOfficialStyle(
                                s = s,
                                shapeKey = normalizedShape,
                                t = t,
                                blink = blink,
                                livingState = effectiveState,
                                pal = palette,
                                eyeColor = eyeColor,
                                cachedPath = cachedBodyPath,
                                cachedStroke = cachedStroke
                            )
                            BotAvatarStyle.chassis -> drawChassisStyle(
                                s = s,
                                shapeKey = normalizedShape,
                                t = t,
                                blink = blink,
                                isActive = activeFlag,
                                livingState = effectiveState,
                                pal = palette,
                                isDark = isDark,
                                eyeColor = eyeColor,
                                cachedPath = cachedBodyPath,
                                cachedBrush = bodyBrush
                            )
                            BotAvatarStyle.antenna -> drawAntennaStyle(s, normalizedShape, t, blink, activeFlag, palette, isDark, cachedBodyPath, bodyBrush, scratchStemPath)
                            BotAvatarStyle.visor -> drawVisorStyle(s, normalizedShape, t, blink, activeFlag, palette, isDark, cachedBodyPath)
                            BotAvatarStyle.pixel -> drawPixelStyle(s, normalizedShape, t, blink, activeFlag, palette, isDark, cachedBodyPath)
                        }
                    }
                }
            }
    )
}

@Composable
fun RokBotGroupLivingMosaic(
    memberAvatars: List<Triple<String, BotAvatarStyle, String>>,
    memberColors: List<Color>,
    size: Dp = RokBotSize.listAvatar,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val shown = memberAvatars.take(4)
    Column(
        modifier = modifier
            .size(size)
            .clip(CircleShape)
            .background(colors.bgSurface2),
        verticalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally
    ) {
        if (shown.size <= 2) {
            val cellSize = size * 0.43f
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 2.dp),
                horizontalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically
            ) {
                shown.forEachIndexed { idx, (id, style, shape) ->
                    Box(modifier = Modifier.size(cellSize), contentAlignment = Alignment.Center) {
                        RokBotLivingAvatar(
                            id = id,
                            style = style,
                            shapeKey = shape,
                            baseColor = memberColors.getOrElse(idx) { AvatarHelpers.colorFor(id) },
                            size = cellSize
                        )
                    }
                }
            }
        } else {
            val cellSize = size * 0.40f
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically
            ) {
                shown.take(2).forEachIndexed { idx, (id, style, shape) ->
                    Box(modifier = Modifier.size(cellSize), contentAlignment = Alignment.Center) {
                        RokBotLivingAvatar(
                            id = id,
                            style = style,
                            shapeKey = shape,
                            baseColor = memberColors.getOrElse(idx) { AvatarHelpers.colorFor(id) },
                            size = cellSize
                        )
                    }
                }
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(2.dp, Alignment.CenterHorizontally),
                verticalAlignment = Alignment.CenterVertically
            ) {
                shown.drop(2).forEachIndexed { idx, (id, style, shape) ->
                    Box(modifier = Modifier.size(cellSize), contentAlignment = Alignment.Center) {
                        RokBotLivingAvatar(
                            id = id,
                            style = style,
                            shapeKey = shape,
                            baseColor = memberColors.getOrElse(idx + 2) { AvatarHelpers.colorFor(id) },
                            size = cellSize
                        )
                    }
                }
            }
        }
    }
}

private data class AvatarShaderPalette(
    val top: Color,
    val mid: Color,
    val bot: Color,
    val accent: Color
)

private fun buildAvatarPalette(base: Color, isDark: Boolean): AvatarShaderPalette {
    val top = lerp(base, Color.White, if (isDark) 0.22f else 0.18f)
    val bot = lerp(base, Color(0xFF0A0F1C), 0.12f)
    val lum = base.red * 0.299f + base.green * 0.587f + base.blue * 0.114f
    val chroma = maxOf(base.red, base.green, base.blue) - minOf(base.red, base.green, base.blue)
    val accent = if (lum < 0.19f && chroma < 0.11f) {
        Color(0xFF38BDF8)
    } else {
        lerp(base, Color.White, 0.56f)
    }
    return AvatarShaderPalette(top = top, mid = base, bot = bot, accent = accent)
}

fun normalizeShapeKey(raw: String?): String = when (raw?.trim()?.lowercase()) {
    "circle", "blob" -> "blob"
    "cloud" -> "cloud"
    "hex", "hexagon", "octagon" -> "hex"
    "heart" -> "heart"
    "star" -> "star"
    "square", "rounded", "tile" -> "tile"
    "squircle" -> "squircle"
    "pebble" -> "pebble"
    "tablet", "pill" -> "tablet"
    "wedge", "triangle" -> "wedge"
    "house", "home" -> "house"
    "sparkle" -> "sparkle"
    "flower" -> "flower"
    "clover" -> "clover"
    "teardrop", "drop" -> "teardrop"
    "shield" -> "shield"
    "gem", "crystal" -> "gem"
    "dome", "arch" -> "dome"
    "leaf" -> "leaf"
    "egg" -> "egg"
    else -> "blob"
}

private val canonicalShapePathCache = android.util.LruCache<String, Path>(64)
private val idleAvatarRasterCache = android.util.LruCache<String, ImageBitmap>(128)

/** Clears the cached rasterized idle bot avatars on memory pressure. */
fun clearIdleAvatarRasterCache() {
    synchronized(idleAvatarRasterCache) {
        idleAvatarRasterCache.evictAll()
    }
}

/**
 * Scales the canonical 0..100 single-outline organic silhouette from [RokBotAvatarShapes] to
 * [sizePx] so every avatar, shape chip, and detail hero shares identical geometry with Web & iOS.
 */
internal fun buildCanonicalShapePath(shapeKey: String, sizePx: Float): Path {
    val normKey = normalizeShapeKey(shapeKey)
    val sizeKey = kotlin.math.round(sizePx).toInt().coerceAtLeast(1)
    val cacheKey = "$normKey|$sizeKey"
    synchronized(canonicalShapePathCache) {
        canonicalShapePathCache.get(cacheKey)?.let { return it }
    }
    val canonical = RokBotAvatarShapes.path(normKey)
    val scaled = android.graphics.Path(canonical)
    val scale = sizePx / 100f
    val matrix = Matrix().apply { setScale(scale, scale) }
    scaled.transform(matrix)
    val composePath = scaled.asComposePath()
    synchronized(canonicalShapePathCache) {
        canonicalShapePathCache.put(cacheKey, composePath)
    }
    return composePath
}

private fun buildShapePath(shapeKey: String, sizePx: Float): Path =
    buildCanonicalShapePath(shapeKey, sizePx)

private fun DrawScope.drawShapeBody(
    path: Path,
    s: Float,
    pal: AvatarShaderPalette,
    @Suppress("UNUSED_PARAMETER") isDark: Boolean,
    cachedBrush: Brush? = null
) {
    val brush = cachedBrush ?: Brush.linearGradient(
        colors = listOf(pal.top, pal.mid),
        start = Offset(0f, 0f),
        end = Offset(s, s)
    )
    drawPath(path = path, brush = brush)
}

private fun DrawScope.drawPillEye(
    cx: Float,
    cy: Float,
    w: Float,
    h: Float,
    deg: Float = 0f,
    scaleY: Float = 1f,
    color: Color = Color.White
) {
    withTransform({
        translate(left = cx, top = cy)
        if (deg != 0f) rotate(degrees = deg, pivot = Offset.Zero)
        scale(scaleX = 1f, scaleY = scaleY.coerceAtLeast(0.08f), pivot = Offset.Zero)
    }) {
        drawRoundRect(
            color = color,
            topLeft = Offset(-w / 2f, -h / 2f),
            size = Size(w, h),
            cornerRadius = CornerRadius(w / 2f, w / 2f)
        )
    }
}

private fun DrawScope.drawLivingFace(
    u: Float,
    shapeKey: String,
    t: Double,
    blink: Float,
    livingState: BotLivingState,
    eyeColor: Color
) {
    val m = eyeMetricsForShape(shapeKey)
    val w = 13f * m.scale * u
    val h = 28.5f * m.scale * u
    val gap = 32f * m.scale * u
    val cx = m.cx * u
    val cy = m.cy * u
    val lx = cx - gap / 2f
    val rx = cx + gap / 2f
    val blinkSy = (1f - blink).coerceAtLeast(0.08f)

    when (livingState) {
        BotLivingState.IDLE -> {
            drawPillEye(lx, cy, w, h, 0f, blinkSy, eyeColor)
            drawPillEye(rx, cy, w, h, 0f, blinkSy, eyeColor)
        }
        BotLivingState.LISTENING -> {
            val pulse = (1f + 0.04f * sin(t * 2.0)).toFloat()
            drawPillEye(lx, cy, w, h * 1.06f * pulse, 0f, blinkSy, eyeColor)
            drawPillEye(rx, cy, w, h * 1.06f * pulse, 0f, blinkSy, eyeColor)
        }
        BotLivingState.THINKING -> {
            // 3 bouncing dots
            val dotR = 4.8f * m.scale * u
            for (i in -1..1) {
                val bounce = (-abs(sin(t * 2.4 - i * 0.7)) * 7.5f * m.scale * u).toFloat()
                drawCircle(
                    color = eyeColor,
                    radius = dotR,
                    center = Offset(cx + i * 14f * m.scale * u, cy + bounce)
                )
            }
        }
        BotLivingState.WORKING -> {
            val gx = (sin(t * 2.0) * 3.0f * m.scale * u).toFloat()
            val gy = (cos(t * 4.0) * 1.4f * m.scale * u).toFloat()
            drawPillEye(lx + gx, cy + gy, w, h * 0.92f, 0f, 1f, eyeColor)
            drawPillEye(rx + gx, cy + gy, w, h * 0.92f, 0f, 1f, eyeColor)
        }
        BotLivingState.STREAMING -> {
            val gy = (sin(t * 2.6) * 2.0f * m.scale * u).toFloat()
            drawPillEye(lx, cy + gy, w, h, 0f, blinkSy, eyeColor)
            drawPillEye(rx, cy + gy, w, h, 0f, blinkSy, eyeColor)
        }
        BotLivingState.SEARCHING -> {
            // Radar sweep
            val sweepX = (sin(t * 2.5) * 10f * m.scale * u).toFloat()
            val radarR = 14f * m.scale * u
            drawCircle(
                color = eyeColor.copy(alpha = 0.28f),
                radius = radarR,
                center = Offset(cx, cy),
                style = Stroke(width = 2.4f * u)
            )
            drawCircle(
                color = eyeColor,
                radius = 4.6f * m.scale * u,
                center = Offset(cx + sweepX, cy)
            )
        }
        BotLivingState.WAITING -> {
            // Orbiting indicator dots
            val r = 13f * m.scale * u
            for (i in 0..2) {
                val a = t * 1.8 + i * (2.0 * PI / 3.0)
                drawCircle(
                    color = eyeColor.copy(alpha = 0.55f + 0.45f * ((i + 1) / 3f)),
                    radius = 4.0f * m.scale * u,
                    center = Offset(cx + (cos(a) * r).toFloat(), cy + (sin(a) * r).toFloat())
                )
            }
        }
        BotLivingState.SPAWNING -> {
            // Gather inward
            val frac = ((sin(t * 2.2) + 1.0) * 0.5).toFloat()
            val spread = (16f - 8f * frac) * m.scale * u
            for (i in 0..3) {
                val a = i * (PI / 2.0) + t * 0.8
                drawCircle(
                    color = eyeColor,
                    radius = 3.8f * m.scale * u,
                    center = Offset(cx + (cos(a) * spread).toFloat(), cy + (sin(a) * spread).toFloat())
                )
            }
        }
        BotLivingState.BLOCKED -> {
            // Confused asymmetric eyes
            drawPillEye(lx, cy - 2f * u, w, h * 0.96f, 0f, 1f, eyeColor)
            drawPillEye(rx, cy + 3f * u, w, h * 0.58f, 0f, 1f, eyeColor)
        }
        BotLivingState.DROWSY -> {
            // Sleepy relaxed eyes
            drawPillEye(lx, cy + 3f * u, w * 1.05f, h * 0.34f, 0f, 1f, eyeColor)
            drawPillEye(rx, cy + 3f * u, w * 1.05f, h * 0.34f, 0f, 1f, eyeColor)
        }
        BotLivingState.FINISHED -> {
            // Happy upward crescents
            val arcW = 14f * m.scale * u
            val arcH = 12f * m.scale * u
            val strokeW = 3.8f * m.scale * u
            drawArc(
                color = eyeColor,
                startAngle = 195f,
                sweepAngle = 150f,
                useCenter = false,
                topLeft = Offset(lx - arcW / 2f, cy - arcH / 2f),
                size = Size(arcW, arcH),
                style = Stroke(width = strokeW, cap = StrokeCap.Round)
            )
            drawArc(
                color = eyeColor,
                startAngle = 195f,
                sweepAngle = 150f,
                useCenter = false,
                topLeft = Offset(rx - arcW / 2f, cy - arcH / 2f),
                size = Size(arcW, arcH),
                style = Stroke(width = strokeW, cap = StrokeCap.Round)
            )
        }
        BotLivingState.FAILED -> {
            // Sad drooped pill eyes
            drawPillEye(lx, cy + 2f * u, w * 0.96f, h * 0.62f, -16f, 1f, eyeColor)
            drawPillEye(rx, cy + 2f * u, w * 0.96f, h * 0.62f, 16f, 1f, eyeColor)
        }
    }
}

private fun DrawScope.drawOfficialStyle(
    s: Float,
    shapeKey: String,
    t: Double,
    blink: Float,
    livingState: BotLivingState,
    pal: AvatarShaderPalette,
    eyeColor: Color,
    cachedPath: Path? = null,
    cachedStroke: Stroke? = null
) {
    val u = s / 100f
    val path = cachedPath ?: buildShapePath(shapeKey, s)

    val (sx, sy, tilt) = when (livingState) {
        BotLivingState.IDLE -> Triple(1f, 1f, 0f)
        BotLivingState.STREAMING -> Triple(1f, 1f, (sin(t * 2.2) * 3.0).toFloat())
        BotLivingState.BLOCKED -> Triple(1f, 1f, -6f)
        BotLivingState.DROWSY -> Triple(
            (1.0 + 0.015 * sin(t)).toFloat(),
            (1.0 - 0.015 * sin(t)).toFloat(),
            0f
        )
        else -> Triple(
            (1.0 + 0.018 * sin(t * 2.0)).toFloat(),
            (1.0 + 0.018 * cos(t * 2.0)).toFloat(),
            (sin(t * 1.4) * 0.8).toFloat()
        )
    }

    withTransform({
        if (tilt != 0f) rotate(degrees = tilt, pivot = Offset(s / 2f, s / 2f))
        if (sx != 1f || sy != 1f) scale(scaleX = sx, scaleY = sy, pivot = Offset(s / 2f, s / 2f))
    }) {
        // Pure flat official color (zero glare, zero gradient, zero orbiting dot)
        drawPath(path = path, color = pal.mid)
        drawPath(path = path, color = Color.Black.copy(alpha = 0.06f), style = cachedStroke ?: Stroke(width = 1.2f * u))
        drawLivingFace(
            u = u,
            shapeKey = shapeKey,
            t = t,
            blink = blink,
            livingState = livingState,
            eyeColor = eyeColor
        )
    }
}

private fun DrawScope.drawOrbStyle(
    s: Float,
    shapeKey: String,
    t: Double,
    blink: Float,
    livingState: BotLivingState,
    pal: AvatarShaderPalette,
    eyeColor: Color,
    cachedPath: Path? = null,
    cachedStroke: Stroke? = null
) {
    val u = s / 100f
    val path = cachedPath ?: buildShapePath(shapeKey, s)

    val (sx, sy, tilt) = when (livingState) {
        BotLivingState.IDLE -> Triple(
            (1.0 + 0.036 * sin(t * 2.0)).toFloat(),
            (1.0 + 0.036 * cos(t * 2.0)).toFloat(),
            (sin(t * 2.0) * 1.6).toFloat()
        )
        BotLivingState.STREAMING -> Triple(
            1f,
            1f,
            (sin(t * 2.2) * 3.0).toFloat()
        )
        BotLivingState.BLOCKED -> Triple(1f, 1f, -6f)
        BotLivingState.DROWSY -> Triple(
            (1.0 + 0.015 * sin(t)).toFloat(),
            (1.0 - 0.015 * sin(t)).toFloat(),
            0f
        )
        else -> Triple(
            (1.0 + 0.050 * sin(t)).toFloat(),
            (1.0 + 0.050 * cos(t)).toFloat(),
            (sin(t) * 2.0).toFloat()
        )
    }

    withTransform({
        if (tilt != 0f) rotate(degrees = tilt, pivot = Offset(s / 2f, s / 2f))
        if (sx != 1f || sy != 1f) scale(scaleX = sx, scaleY = sy, pivot = Offset(s / 2f, s / 2f))
    }) {
        // Pure flat official color matching Grok Bot style (no glare/core glow/specular sheen)
        drawPath(path = path, color = pal.mid)
        drawPath(path = path, color = Color.Black.copy(alpha = 0.06f), style = cachedStroke ?: Stroke(width = 1.2f * u))

        drawLivingFace(
            u = u,
            shapeKey = shapeKey,
            t = t,
            blink = blink,
            livingState = livingState,
            eyeColor = eyeColor
        )
    }

    // Original RokBot elliptical orbiting satellite dot (no blurred glare halo)
    if (s >= 16f * density) {
        val cx = s * 0.5f
        val cy = s * 0.5f
        val angleRad = t - 0.8
        val orbitRx = 0.44f * s
        val orbitRy = 0.44f * 0.88f * s
        val px = cx + cos(angleRad).toFloat() * orbitRx
        val py = cy + sin(angleRad).toFloat() * orbitRy
        val dotR = 0.046f * s
        drawCircle(
            color = pal.accent,
            radius = dotR,
            center = Offset(px, py)
        )
        drawCircle(
            color = Color(0x240F172A),
            radius = dotR,
            center = Offset(px, py),
            style = Stroke(width = 0.6f * u)
        )
    }
}

private fun DrawScope.drawChassisStyle(
    s: Float,
    shapeKey: String,
    t: Double,
    blink: Float,
    isActive: Boolean,
    livingState: BotLivingState,
    pal: AvatarShaderPalette,
    isDark: Boolean,
    eyeColor: Color,
    cachedPath: Path? = null,
    cachedBrush: Brush? = null
) {
    val u = s / 100f
    val path = cachedPath ?: buildShapePath(shapeKey, s)
    val breath = if (livingState == BotLivingState.IDLE) 1f else (1.0 + sin(t * 2.2) * 0.018).toFloat()
    val bob = if (livingState == BotLivingState.IDLE) 0f else (sin(t * 2.4) * s * 0.012).toFloat()
    val tilt = if (livingState == BotLivingState.STREAMING || isActive) (sin(t * 2.0) * 2.6).toFloat() else 0f

    withTransform({
        translate(left = 0f, top = bob)
        if (tilt != 0f) rotate(degrees = tilt, pivot = Offset(s / 2f, s / 2f))
        if (breath != 1f) scale(scaleX = breath, scaleY = breath, pivot = Offset(s / 2f, s / 2f))
    }) {
        drawShapeBody(path, s, pal, isDark, cachedBrush)
        val bx = 74f * u
        val by = 22f * u
        val beaconScale = if (isActive) (0.85 + abs(sin(t * 5.0)) * 0.35).toFloat() else 1f
        if (isActive) {
            val halo = ((t * 1.4) % 1.0).toFloat()
            drawCircle(
                color = pal.accent.copy(alpha = ((1f - halo) * 0.65f).coerceIn(0f, 1f)),
                radius = (4.2f + halo * 7.2f) * u,
                center = Offset(bx, by),
                style = Stroke(width = 1.8f * u)
            )
        }
        drawCircle(color = pal.accent, radius = 4.2f * u * beaconScale, center = Offset(bx, by))

        drawLivingFace(
            u = u,
            shapeKey = shapeKey,
            t = t,
            blink = blink,
            livingState = livingState,
            eyeColor = eyeColor
        )
    }
}

private fun DrawScope.drawAntennaStyle(
    s: Float,
    shapeKey: String,
    t: Double,
    blink: Float,
    isActive: Boolean,
    pal: AvatarShaderPalette,
    isDark: Boolean,
    cachedPath: Path? = null,
    cachedBrush: Brush? = null,
    scratchStemPath: Path? = null
) {
    val u = s / 100f
    val path = cachedPath ?: buildShapePath(shapeKey, s)
    val bob = if (isActive) (sin(t * 3.5) * s * 0.018).toFloat() else 0f
    val sway = if (isActive) (sin(t * 4.0) * 0.14).toFloat() else 0f

    withTransform({
        translate(left = 0f, top = bob)
    }) {
        val stemPath = scratchStemPath ?: Path()
        for (side in intArrayOf(-1, 1)) {
            val rootX = (50f + side * 14f) * u
            val rootY = 27f * u
            val tipX = rootX + (side * 6f + (if (isActive) sin(t * 3.0 + side).toFloat() * 2.2f else 0f) + sway * 7f) * u
            val tipY = (8f + abs(sway) * 2f) * u
            stemPath.reset()
            stemPath.moveTo(rootX, rootY)
            stemPath.quadraticTo(rootX + side * 2f * u, (rootY + tipY) / 2f, tipX, tipY)
            drawPath(
                path = stemPath,
                color = pal.mid,
                style = Stroke(width = 4.0f * u, cap = StrokeCap.Round, join = StrokeJoin.Round)
            )
            if (isActive) {
                val pulse = ((t * 1.8 + (if (side > 0) 0.5 else 0.0)) % 1.0).toFloat()
                drawCircle(
                    color = pal.accent.copy(alpha = ((1f - pulse) * 0.6f).coerceIn(0f, 1f)),
                    radius = (3.8f + pulse * 6.5f) * u,
                    center = Offset(tipX, tipY),
                    style = Stroke(width = 1.8f * u)
                )
            }
            drawCircle(color = pal.accent, radius = 4.4f * u, center = Offset(tipX, tipY))
        }

        withTransform({
            scale(scaleX = 0.84f, scaleY = 0.84f, pivot = Offset(50f * u, 57f * u))
            translate(left = 0f, top = 7f * u)
        }) {
            drawShapeBody(path, s, pal, isDark)
        }

        val vw = 44f * u
        val vh = 24f * u
        val vx = 50f * u - vw / 2f
        val vy = 56f * u - vh / 2f
        drawRoundRect(
            color = Color(0xFF0F172A),
            topLeft = Offset(vx, vy),
            size = Size(vw, vh),
            cornerRadius = CornerRadius(vh * 0.45f, vh * 0.45f)
        )

        val gx = if (isActive) (sin(t * 3.5) * vw * 0.07).toFloat() else 0f
        val gy = if (isActive) -vh * 0.06f else 0f
        val eh = vh * 0.48f * (1f - blink).coerceAtLeast(0.1f)
        val ew = vw * 0.18f
        for (side in intArrayOf(-1, 1)) {
            val ex = vx + vw / 2f + side * vw * 0.21f + gx
            val ey = vy + vh / 2f + gy
            drawOval(
                color = Color.White,
                topLeft = Offset(ex - ew / 2f, ey - eh / 2f),
                size = Size(ew, eh)
            )
            if (eh > 5f * u) {
                drawCircle(
                    color = pal.accent,
                    radius = ew * 0.16f,
                    center = Offset(ex - ew * 0.12f, ey - eh * 0.16f)
                )
            }
        }
    }
}

private fun DrawScope.drawVisorStyle(
    s: Float,
    shapeKey: String,
    t: Double,
    blink: Float,
    isActive: Boolean,
    pal: AvatarShaderPalette,
    isDark: Boolean,
    cachedPath: Path? = null
) {
    val u = s / 100f
    val path = cachedPath ?: buildShapePath(shapeKey, s)
    val bob = if (isActive) (sin(t * 4.0) * s * 0.016).toFloat() else 0f

    withTransform({
        translate(left = 0f, top = bob)
    }) {
        drawShapeBody(path, s, pal, isDark)
        val vw = 50f * u
        val vh = 22f * u
        val vx = 50f * u - vw / 2f
        val vy = 52f * u - vh / 2f
        drawRoundRect(
            color = Color(0xFF090D16),
            topLeft = Offset(vx, vy),
            size = Size(vw, vh),
            cornerRadius = CornerRadius(6.5f * u, 6.5f * u)
        )
        drawRoundRect(
            color = Color(0x2EFFFFFF),
            topLeft = Offset(vx, vy),
            size = Size(vw, vh),
            cornerRadius = CornerRadius(6.5f * u, 6.5f * u),
            style = Stroke(width = 1.6f * u)
        )

        if (isActive) {
            val pos = ((sin(t * 2.4) + 1.0) / 2.0).toFloat()
            val beamX = vx + vw * 0.18f + pos * vw * 0.64f
            val beamW = vw * 0.24f
            drawRoundRect(
                brush = Brush.horizontalGradient(
                    colors = listOf(Color.Transparent, pal.accent, Color.Transparent),
                    startX = beamX - beamW,
                    endX = beamX + beamW
                ),
                topLeft = Offset(vx + vw * 0.08f, vy + vh * 0.32f),
                size = Size(vw * 0.84f, vh * 0.36f),
                cornerRadius = CornerRadius(vh * 0.18f, vh * 0.18f)
            )
        } else {
            val h = vh * 0.46f * (1f - blink).coerceAtLeast(0.12f)
            for (side in intArrayOf(-1, 1)) {
                val cx = vx + vw / 2f + side * vw * 0.21f
                val cy = vy + vh / 2f
                drawRoundRect(
                    color = pal.accent,
                    topLeft = Offset(cx - vw * 0.07f, cy - h / 2f),
                    size = Size(vw * 0.14f, h),
                    cornerRadius = CornerRadius(2.6f * u, 2.6f * u)
                )
            }
        }
    }
}

private fun DrawScope.drawPixelStyle(
    s: Float,
    shapeKey: String,
    t: Double,
    blink: Float,
    isActive: Boolean,
    pal: AvatarShaderPalette,
    isDark: Boolean,
    cachedPath: Path? = null
) {
    val u = s / 100f
    val path = cachedPath ?: buildShapePath(shapeKey, s)
    val bob = if (isActive) (sin(t * 4.5) * s * 0.015).roundToInt().toFloat() else 0f

    withTransform({
        translate(left = 0f, top = bob)
    }) {
        drawShapeBody(path, s, pal, isDark)
        val cell = maxOf(2, (4.55f * u).roundToInt())
        val dot = maxOf(1, (cell * 0.72f).roundToInt())
        val inset = (2 * cell - dot) / 2
        val gw = cell * 9
        val gh = cell * 7
        val gx = (50f * u - gw / 2f).roundToInt()
        val gy = (55f * u - gh / 2f).roundToInt()
        val radius = maxOf(1f, 6f * u)

        drawRoundRect(
            color = Color(0xFF0B101B),
            topLeft = Offset(gx.toFloat(), gy.toFloat()),
            size = Size(gw.toFloat(), gh.toFloat()),
            cornerRadius = CornerRadius(radius, radius)
        )

        if (isActive) {
            val active = (floor(t * 4.0).toInt()) % 3
            for (i in 0 until 3) {
                val col = 2 + i * 2
                drawRect(
                    color = if (i == active) pal.accent else Color(0x48FFFFFF),
                    topLeft = Offset((gx + col * cell + inset).toFloat(), (gy + 3 * cell + inset).toFloat()),
                    size = Size(dot.toFloat(), dot.toFloat())
                )
            }
        } else {
            val closed = blink > 0.55f
            for (baseC in intArrayOf(2, 5)) {
                drawRect(
                    color = Color(0xFFF8FAFC),
                    topLeft = Offset((gx + baseC * cell + inset).toFloat(), (gy + 3 * cell + inset).toFloat()),
                    size = Size(dot.toFloat(), dot.toFloat())
                )
                if (!closed) {
                    drawRect(
                        color = Color(0xFFF8FAFC),
                        topLeft = Offset((gx + baseC * cell + inset).toFloat(), (gy + 2 * cell + inset).toFloat()),
                        size = Size(dot.toFloat(), dot.toFloat())
                    )
                }
            }
        }

        val barPhase = (floor(t * 3.0).toInt()) % 3
        val barW = maxOf(2, (5.6f * u).roundToInt())
        val barH = maxOf(1, (2.8f * u).roundToInt())
        val barStep = maxOf(barW + 1, (8.2f * u).roundToInt())
        val barX = (50f * u).roundToInt() - (barStep * 2 + barW) / 2
        val barY = gy - maxOf(barH + 1, (6.2f * u).roundToInt())
        for (i in 0 until 3) {
            val x = barX + i * barStep
            drawRect(
                color = if (isActive && i == barPhase) Color.White else pal.accent,
                topLeft = Offset(x.toFloat(), barY.toFloat()),
                size = Size(barW.toFloat(), barH.toFloat())
            )
        }
    }
}
