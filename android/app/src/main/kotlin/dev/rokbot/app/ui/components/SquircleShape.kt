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

        val path = buildSquirclePath(
            width = size.width,
            height = size.height,
            topLeft = tl,
            topRight = tr,
            bottomRight = br,
            bottomLeft = bl,
            curvature = curvature
        )
        return Outline.Generic(path)
    }

    companion object {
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
    val exp = (2.0 / curvature.coerceIn(2.0f, 6.0f).toDouble())
    val steps = 12
    val halfPi = PI / 2.0

    val path = Path()
    path.moveTo(tl, 0f)

    // Top edge -> Top-Right corner
    path.lineTo(width - tr, 0f)
    if (tr > 0.5f) {
        val cx = width - tr
        val cy = tr
        for (i in 1..steps) {
            val t = (i.toDouble() / steps) * halfPi
            val x = cx + tr * sin(t).pow(exp).toFloat()
            val y = cy - tr * cos(t).pow(exp).toFloat()
            path.lineTo(x, y)
        }
    }

    // Right edge -> Bottom-Right corner
    path.lineTo(width, height - br)
    if (br > 0.5f) {
        val cx = width - br
        val cy = height - br
        for (i in 1..steps) {
            val t = (i.toDouble() / steps) * halfPi
            val x = cx + br * cos(t).pow(exp).toFloat()
            val y = cy + br * sin(t).pow(exp).toFloat()
            path.lineTo(x, y)
        }
    }

    // Bottom edge -> Bottom-Left corner
    path.lineTo(bl, height)
    if (bl > 0.5f) {
        val cx = bl
        val cy = height - bl
        for (i in 1..steps) {
            val t = (i.toDouble() / steps) * halfPi
            val x = cx - bl * sin(t).pow(exp).toFloat()
            val y = cy + bl * cos(t).pow(exp).toFloat()
            path.lineTo(x, y)
        }
    }

    // Left edge -> Top-Left corner
    path.lineTo(0f, tl)
    if (tl > 0.5f) {
        val cx = tl
        val cy = tl
        for (i in 1..steps) {
            val t = (i.toDouble() / steps) * halfPi
            val x = cx - tl * cos(t).pow(exp).toFloat()
            val y = cy - tl * sin(t).pow(exp).toFloat()
            path.lineTo(x, y)
        }
    }

    path.close()
    return path
}
