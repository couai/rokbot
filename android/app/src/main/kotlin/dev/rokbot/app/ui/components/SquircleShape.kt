package dev.rokbot.app.ui.components

import androidx.compose.foundation.shape.GenericShape
import androidx.compose.runtime.Immutable
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Outline
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.LayoutDirection
import androidx.compose.ui.unit.dp
import dev.rokbot.design.tokens.RokBotRadius
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.pow
import kotlin.math.sin

/**
 * Superellipse continuous-corner shape (`|x/a|^n + |y/b|^n = 1`, default curvature `n = 3.2f`,
 * matching `-electron-corner-smoothing: 60%` / Apple continuous corners).
 */
@Immutable
data class SquircleShape(
    val topStart: Dp,
    val topEnd: Dp = topStart,
    val bottomEnd: Dp = topStart,
    val bottomStart: Dp = topStart,
    val curvature: Float = DEFAULT_CURVATURE
) : Shape {
    constructor(radius: Dp, curvature: Float = DEFAULT_CURVATURE) : this(
        topStart = radius,
        topEnd = radius,
        bottomEnd = radius,
        bottomStart = radius,
        curvature = curvature
    )

    override fun createOutline(
        size: Size,
        layoutDirection: LayoutDirection,
        density: Density
    ): Outline {
        if (size.width <= 0f || size.height <= 0f) {
            return Outline.Rectangle(Rect.Zero)
        }
        val tl = with(density) { (if (layoutDirection == LayoutDirection.Ltr) topStart else topEnd).toPx() }
        val tr = with(density) { (if (layoutDirection == LayoutDirection.Ltr) topEnd else topStart).toPx() }
        val br = with(density) { (if (layoutDirection == LayoutDirection.Ltr) bottomEnd else bottomStart).toPx() }
        val bl = with(density) { (if (layoutDirection == LayoutDirection.Ltr) bottomStart else bottomEnd).toPx() }

        val wKey = kotlin.math.round(size.width).toInt()
        val hKey = kotlin.math.round(size.height).toInt()
        val tlKey = kotlin.math.round(tl).toInt()
        val trKey = kotlin.math.round(tr).toInt()
        val brKey = kotlin.math.round(br).toInt()
        val blKey = kotlin.math.round(bl).toInt()
        val curvKey = kotlin.math.round(curvature * 100f).toInt()
        val cacheKey = "$wKey|$hKey|$tlKey|$trKey|$brKey|$blKey|$curvKey"
        synchronized(outlineCache) {
            outlineCache.get(cacheKey)?.let { return it }
        }
        val path = buildSquirclePath(
            width = size.width,
            height = size.height,
            topLeft = tl,
            topRight = tr,
            bottomRight = br,
            bottomLeft = bl,
            curvature = curvature
        )
        val outline = Outline.Generic(path)
        synchronized(outlineCache) {
            outlineCache.put(cacheKey, outline)
        }
        return outline
    }

    companion object {
        private val outlineCache = android.util.LruCache<String, Outline.Generic>(64)
        const val DEFAULT_CURVATURE: Float = 3.2f
        val Card: SquircleShape = SquircleShape(RokBotRadius.card)
        val Input: SquircleShape = SquircleShape(RokBotRadius.input)
        val Sheet: SquircleShape = SquircleShape(
            topStart = RokBotRadius.sheet,
            topEnd = RokBotRadius.sheet,
            bottomEnd = 0.dp,
            bottomStart = 0.dp
        )
    }
}

fun SquircleSheetShape(topRadius: Dp = RokBotRadius.sheet, curvature: Float = SquircleShape.DEFAULT_CURVATURE): SquircleShape =
    SquircleShape(
        topStart = topRadius,
        topEnd = topRadius,
        bottomEnd = 0.dp,
        bottomStart = 0.dp,
        curvature = curvature
    )

fun squircleGenericShape(radius: Dp, curvature: Float = SquircleShape.DEFAULT_CURVATURE): GenericShape =
    GenericShape { size, _ ->
        val r = radius.value * 2.5f // fallback; prefer SquircleShape for density-exact outlines
        addPath(
            buildSquirclePath(
                width = size.width,
                height = size.height,
                topLeft = r,
                topRight = r,
                bottomRight = r,
                bottomLeft = r,
                curvature = curvature
            )
        )
    }

private const val SQUIRCLE_STEPS = 12
private const val SQUIRCLE_HALF_PI = PI / 2.0
private val DEFAULT_EXP = 2.0 / SquircleShape.DEFAULT_CURVATURE.toDouble()
private val DEFAULT_SIN_POW = FloatArray(SQUIRCLE_STEPS) { idx ->
    val t = ((idx + 1).toDouble() / SQUIRCLE_STEPS) * SQUIRCLE_HALF_PI
    sin(t).pow(DEFAULT_EXP).toFloat()
}
private val DEFAULT_COS_POW = FloatArray(SQUIRCLE_STEPS) { idx ->
    val t = ((idx + 1).toDouble() / SQUIRCLE_STEPS) * SQUIRCLE_HALF_PI
    cos(t).pow(DEFAULT_EXP).toFloat()
}

internal fun buildSquirclePath(
    width: Float,
    height: Float,
    topLeft: Float,
    topRight: Float,
    bottomRight: Float,
    bottomLeft: Float,
    curvature: Float = SquircleShape.DEFAULT_CURVATURE
): Path {
    val maxR = minOf(width, height) / 2f
    val tl = topLeft.coerceIn(0f, maxR)
    val tr = topRight.coerceIn(0f, maxR)
    val br = bottomRight.coerceIn(0f, maxR)
    val bl = bottomLeft.coerceIn(0f, maxR)
    val clampedCurv = curvature.coerceIn(2.0f, 6.0f)
    val sinPow: FloatArray
    val cosPow: FloatArray
    if (clampedCurv == SquircleShape.DEFAULT_CURVATURE) {
        sinPow = DEFAULT_SIN_POW
        cosPow = DEFAULT_COS_POW
    } else {
        val exp = 2.0 / clampedCurv.toDouble()
        sinPow = FloatArray(SQUIRCLE_STEPS) { idx ->
            val t = ((idx + 1).toDouble() / SQUIRCLE_STEPS) * SQUIRCLE_HALF_PI
            sin(t).pow(exp).toFloat()
        }
        cosPow = FloatArray(SQUIRCLE_STEPS) { idx ->
            val t = ((idx + 1).toDouble() / SQUIRCLE_STEPS) * SQUIRCLE_HALF_PI
            cos(t).pow(exp).toFloat()
        }
    }

    val path = Path()
    path.moveTo(tl, 0f)

    // Top edge -> Top-Right corner
    path.lineTo(width - tr, 0f)
    if (tr > 0.5f) {
        val cx = width - tr
        val cy = tr
        for (i in 0 until SQUIRCLE_STEPS) {
            val x = cx + tr * sinPow[i]
            val y = cy - tr * cosPow[i]
            path.lineTo(x, y)
        }
    }

    // Right edge -> Bottom-Right corner
    path.lineTo(width, height - br)
    if (br > 0.5f) {
        val cx = width - br
        val cy = height - br
        for (i in 0 until SQUIRCLE_STEPS) {
            val x = cx + br * cosPow[i]
            val y = cy + br * sinPow[i]
            path.lineTo(x, y)
        }
    }

    // Bottom edge -> Bottom-Left corner
    path.lineTo(bl, height)
    if (bl > 0.5f) {
        val cx = bl
        val cy = height - bl
        for (i in 0 until SQUIRCLE_STEPS) {
            val x = cx - bl * sinPow[i]
            val y = cy + bl * cosPow[i]
            path.lineTo(x, y)
        }
    }

    // Left edge -> Top-Left corner
    path.lineTo(0f, tl)
    if (tl > 0.5f) {
        val cx = tl
        val cy = tl
        for (i in 0 until SQUIRCLE_STEPS) {
            val x = cx - tl * cosPow[i]
            val y = cy - tl * sinPow[i]
            path.lineTo(x, y)
        }
    }

    path.close()
    return path
}
