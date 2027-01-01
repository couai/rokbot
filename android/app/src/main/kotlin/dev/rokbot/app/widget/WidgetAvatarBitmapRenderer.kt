package dev.rokbot.app.widget

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Path
import android.graphics.PorterDuff
import android.graphics.PorterDuffXfermode
import android.graphics.RectF
import android.util.LruCache
import androidx.compose.ui.graphics.toArgb
import dev.rokbot.app.ui.theme.AvatarHelpers
import dev.rokbot.nativeapp.RokBotAvatarShapes

/**
 * Renders authentic RokBot organic silhouette avatars (from [RokBotAvatarShapes]) with
 * twin vertical capsule eyes and an optional subtle status dot into a crisp Bitmap for Glance/AppWidgets.
 */
object WidgetAvatarBitmapRenderer {
    private const val MAX_CACHE_BYTES = 2 * 1024 * 1024 // 2 MiB

    private data class CacheKey(
        val shapeKey: String,
        val colorKey: String,
        val statusKind: String,
        val safeSize: Int,
        val isDark: Boolean,
        val ringColorArgb: Int
    )

    private val cacheLock = Any()

    // Cached bitmaps are never mutated after rendering and never recycled on eviction
    // because Glance / Compose ImageProviders may still reference an evicted bitmap.
    private val bitmapCache = object : LruCache<CacheKey, Bitmap>(MAX_CACHE_BYTES) {
        override fun sizeOf(key: CacheKey, value: Bitmap): Int = value.byteCount.coerceAtLeast(1)
    }

    internal fun clearCacheForTest() {
        synchronized(cacheLock) {
            bitmapCache.evictAll()
        }
    }

    internal fun cacheByteSizeForTest(): Int = synchronized(cacheLock) { bitmapCache.size() }

    internal fun cacheMaxByteSizeForTest(): Int = bitmapCache.maxSize()

    fun render(
        shapeKey: String,
        colorKey: String,
        statusKind: String,
        sizePx: Int,
        isDark: Boolean,
        ringColorArgb: Int
    ): Bitmap {
        val safeSize = sizePx.coerceIn(32, 256)
        val key = CacheKey(shapeKey, colorKey, statusKind, safeSize, isDark, ringColorArgb)
        synchronized(cacheLock) {
            val cached = bitmapCache.get(key)
            if (cached != null && !cached.isRecycled) {
                return cached
            }
            if (cached != null) {
                bitmapCache.remove(key)
            }
        }

        val bitmap = renderUncached(shapeKey, colorKey, statusKind, safeSize, isDark)
        synchronized(cacheLock) {
            val existing = bitmapCache.get(key)
            if (existing != null && !existing.isRecycled) {
                return existing
            }
            bitmapCache.put(key, bitmap)
        }
        return bitmap
    }

    private fun renderUncached(
        shapeKey: String,
        colorKey: String,
        statusKind: String,
        safeSize: Int,
        isDark: Boolean
    ): Bitmap {
        val bitmap = Bitmap.createBitmap(safeSize, safeSize, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(bitmap)

        val canonical = AvatarHelpers.canonicalColorId(colorKey) ?: "blue"
        val swatch = AvatarHelpers.allPalette.firstOrNull { it.id == canonical }
        val fillArgb = if (swatch != null) {
            (if (isDark) swatch.darkColor else swatch.color).toArgb()
        } else {
            if (isDark) 0xFF2A92FE.toInt() else 0xFF1084FE.toInt()
        }
        val eyeArgb = if (isDark && canonical == "black") 0xFF141414.toInt() else Color.WHITE

        val inset = safeSize * 0.04f
        val drawSize = safeSize - inset * 2f

        val basePath = RokBotAvatarShapes.path(shapeKey)
        val scaledPath = Path(basePath)
        val matrix = Matrix().apply {
            setScale(drawSize / 100f, drawSize / 100f)
            postTranslate(inset, inset)
        }
        scaledPath.transform(matrix)

        val bodyPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.FILL
            color = fillArgb
        }
        canvas.drawPath(scaledPath, bodyPaint)

        // Twin vertical pill eyes
        val eyePaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
            style = Paint.Style.FILL
            color = eyeArgb
        }
        val eyeW = drawSize * 0.115f
        val eyeH = drawSize * 0.25f
        val eyeGap = drawSize * 0.14f
        val cx = safeSize / 2f
        val cy = safeSize / 2f - drawSize * 0.03f
        val rx = eyeW / 2f

        val leftEye = RectF(cx - eyeGap / 2f - eyeW, cy - eyeH / 2f, cx - eyeGap / 2f, cy + eyeH / 2f)
        val rightEye = RectF(cx + eyeGap / 2f, cy - eyeH / 2f, cx + eyeGap / 2f + eyeW, cy + eyeH / 2f)
        canvas.drawRoundRect(leftEye, rx, rx, eyePaint)
        canvas.drawRoundRect(rightEye, rx, rx, eyePaint)

        // Subtle status dot at bottom-right
        val dotArgb: Int? = when (statusKind) {
            "pending" -> if (isDark) 0xFFFBBF24.toInt() else 0xFFD97706.toInt()
            "running" -> if (isDark) 0xFF4ADE80.toInt() else 0xFF16A34A.toInt()
            "unread" -> if (isDark) 0xFF60A5FA.toInt() else 0xFF2563EB.toInt()
            else -> null
        }

        if (dotArgb != null) {
            val dotRadius = (safeSize * 0.125f).coerceAtLeast(4.5f)
            val ringStroke = (safeSize * 0.045f).coerceAtLeast(2.0f)
            val dotCx = safeSize - dotRadius - ringStroke * 0.6f
            val dotCy = safeSize - dotRadius - ringStroke * 0.6f

            val ringPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                style = Paint.Style.FILL
                xfermode = PorterDuffXfermode(PorterDuff.Mode.CLEAR)
            }
            canvas.drawCircle(dotCx, dotCy, dotRadius + ringStroke, ringPaint)

            val dotPaint = Paint(Paint.ANTI_ALIAS_FLAG).apply {
                style = Paint.Style.FILL
                color = dotArgb
            }
            canvas.drawCircle(dotCx, dotCy, dotRadius, dotPaint)
        }

        return bitmap
    }
}
