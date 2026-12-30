package dev.rokbot.app.ui.components

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Rect
import android.media.ExifInterface
import android.net.Uri
import android.provider.OpenableColumns
import android.util.Base64
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Image
import androidx.compose.material.icons.rounded.Remove
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.ByteArrayOutputStream
import java.io.InputStream
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

const val MAX_AVATAR_SOURCE_BYTES: Long = 25L * 1024L * 1024L
const val MAX_AVATAR_UPLOAD_BYTES: Long = 5L * 1024L * 1024L
const val AVATAR_OUTPUT_SIZE_PX: Int = 256
const val AVATAR_DECODE_MAX_EDGE_PX: Int = 2048
const val MIN_CROP_ZOOM: Float = 1.0f
const val MAX_CROP_ZOOM: Float = 5.0f

data class CropBounds(
    val left: Int,
    val top: Int,
    val right: Int,
    val bottom: Int
) {
    val width: Int get() = right - left
    val height: Int get() = bottom - top
    fun toAndroidRect(): Rect = Rect(left, top, right, bottom)
}

/**
 * Pure geometry helpers for the 272dp circular avatar crop viewport so pan/zoom clamping and
 * exact source-square extraction remain consistent and unit-testable.
 */
object AvatarCropMath {
    fun computeInSampleSize(srcWidth: Int, srcHeight: Int, maxEdgePx: Int = AVATAR_DECODE_MAX_EDGE_PX): Int {
        if (srcWidth <= 0 || srcHeight <= 0 || maxEdgePx <= 0) return 1
        var sample = 1
        val longEdge = max(srcWidth, srcHeight)
        while (longEdge / sample > maxEdgePx) {
            sample *= 2
        }
        return sample
    }

    fun clampZoom(zoom: Float): Float = zoom.coerceIn(MIN_CROP_ZOOM, MAX_CROP_ZOOM)

    fun maxPanOffsets(
        imageWidth: Int,
        imageHeight: Int,
        zoom: Float,
        viewportPx: Float
    ): Pair<Float, Float> {
        if (imageWidth <= 0 || imageHeight <= 0 || viewportPx <= 0f) return 0f to 0f
        val z = clampZoom(zoom)
        val baseScale = viewportPx / min(imageWidth, imageHeight).toFloat()
        val displayedW = imageWidth * baseScale * z
        val displayedH = imageHeight * baseScale * z
        val maxX = ((displayedW - viewportPx) / 2f).coerceAtLeast(0f)
        val maxY = ((displayedH - viewportPx) / 2f).coerceAtLeast(0f)
        return maxX to maxY
    }

    fun clampPose(
        imageWidth: Int,
        imageHeight: Int,
        zoom: Float,
        offsetX: Float,
        offsetY: Float,
        viewportPx: Float
    ): Triple<Float, Float, Float> {
        val z = clampZoom(zoom)
        val (maxX, maxY) = maxPanOffsets(imageWidth, imageHeight, z, viewportPx)
        return Triple(
            z,
            offsetX.coerceIn(-maxX, maxX),
            offsetY.coerceIn(-maxY, maxY)
        )
    }

    /**
     * Softly resists values outside `[minVal, maxVal]` up to `±elasticSpan` using an asymptotic
     * rubber-band curve `excess * span / (excess + span)`.
     */
    fun applyRubberBand(
        value: Float,
        minVal: Float,
        maxVal: Float,
        elasticSpan: Float
    ): Float {
        if (elasticSpan <= 0f) return value.coerceIn(minVal, maxVal)
        return when {
            value < minVal -> {
                val excess = minVal - value
                minVal - (excess * elasticSpan) / (excess + elasticSpan)
            }
            value > maxVal -> {
                val excess = value - maxVal
                maxVal + (excess * elasticSpan) / (excess + elasticSpan)
            }
            else -> value
        }
    }

    /**
     * Computes `(nextZoom, nextOffsetX, nextOffsetY)` when zooming by [gestureZoom] and panning by
     * `(panX, panY)` around a pinch focal point `(centroidX, centroidY)` in viewport coordinates.
     */
    fun computeCentroidZoomPose(
        currentZoom: Float,
        currentOffsetX: Float,
        currentOffsetY: Float,
        gestureZoom: Float,
        panX: Float,
        panY: Float,
        centroidX: Float,
        centroidY: Float,
        viewportPx: Float,
        minZoom: Float = MIN_CROP_ZOOM,
        maxZoom: Float = MAX_CROP_ZOOM
    ): Triple<Float, Float, Float> {
        val safeCurrent = currentZoom.coerceAtLeast(0.01f)
        val rawNextZoom = (safeCurrent * gestureZoom).coerceIn(minZoom, maxZoom)
        val scaleDelta = rawNextZoom / safeCurrent
        val half = viewportPx / 2f
        val relX = centroidX - half
        val relY = centroidY - half
        val nextX = currentOffsetX * scaleDelta + relX * (1f - scaleDelta) + panX
        val nextY = currentOffsetY * scaleDelta + relY * (1f - scaleDelta) + panY
        return Triple(rawNextZoom, nextX, nextY)
    }

    /**
     * Rubber-band pose for active touch manipulation allowing elastic over-zoom (`0.72x .. 5.8x`)
     * and over-pan beyond crop edges before spring bounce-back on pointer release.
     */
    fun rubberBandPose(
        imageWidth: Int,
        imageHeight: Int,
        rawZoom: Float,
        rawOffsetX: Float,
        rawOffsetY: Float,
        viewportPx: Float
    ): Triple<Float, Float, Float> {
        val rubberZoom = applyRubberBand(
            value = rawZoom,
            minVal = MIN_CROP_ZOOM,
            maxVal = MAX_CROP_ZOOM,
            elasticSpan = 0.45f
        ).coerceIn(0.70f, MAX_CROP_ZOOM + 0.65f)
        val (maxX, maxY) = maxPanOffsets(
            imageWidth = imageWidth,
            imageHeight = imageHeight,
            zoom = rubberZoom.coerceAtLeast(MIN_CROP_ZOOM),
            viewportPx = viewportPx
        )
        val elasticPan = (viewportPx * 0.22f).coerceAtLeast(24f)
        return Triple(
            rubberZoom,
            applyRubberBand(rawOffsetX, -maxX, maxX, elasticPan),
            applyRubberBand(rawOffsetY, -maxY, maxY, elasticPan)
        )
    }

    /**
     * Converts the interactive `(zoom, offsetX, offsetY)` pose inside a square [viewportPx] frame
     * into exact pixel bounds inside the EXIF-corrected source bitmap.
     */
    fun computeSourceCropBounds(
        imageWidth: Int,
        imageHeight: Int,
        zoom: Float,
        offsetX: Float,
        offsetY: Float,
        viewportPx: Float
    ): CropBounds {
        if (imageWidth <= 0 || imageHeight <= 0 || viewportPx <= 0f) {
            return CropBounds(0, 0, max(1, imageWidth), max(1, imageHeight))
        }
        val (z, clampedX, clampedY) = clampPose(imageWidth, imageHeight, zoom, offsetX, offsetY, viewportPx)
        val baseScale = viewportPx / min(imageWidth, imageHeight).toFloat()
        val totalScale = baseScale * z
        val sideF = (viewportPx / totalScale).coerceIn(1f, min(imageWidth, imageHeight).toFloat())
        val centerX = (imageWidth / 2f) - (clampedX / totalScale)
        val centerY = (imageHeight / 2f) - (clampedY / totalScale)
        val side = sideF.roundToInt().coerceIn(1, min(imageWidth, imageHeight))
        val left = (centerX - side / 2f).roundToInt().coerceIn(0, (imageWidth - side).coerceAtLeast(0))
        val top = (centerY - side / 2f).roundToInt().coerceIn(0, (imageHeight - side).coerceAtLeast(0))
        return CropBounds(left = left, top = top, right = left + side, bottom = top + side)
    }
}

sealed class PhotoDecodeError(val messageZh: String, val messageEn: String) : Exception(messageEn) {
    object TooLarge : PhotoDecodeError(
        "请选择小于 25 MB 的图片",
        "Choose a photo under 25 MB."
    )
    object Unreadable : PhotoDecodeError(
        "无法打开此图片，请重新选择",
        "Couldn't open this photo. Choose another."
    )
    object ExportTooLarge : PhotoDecodeError(
        "裁剪后的图片超过 5 MB 限制",
        "Cropped image exceeds the 5 MB upload limit."
    )
}

/**
 * Memory-safe, EXIF-aware bitmap decoder and 256×256 PNG exporter shared by Bot, Group, and User
 * Account avatar flows.
 */
object AvatarPhotoLoader {
    fun checkFileSizeBytes(context: Context, uri: Uri): Long {
        val cr = context.contentResolver
        runCatching {
            cr.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val idx = c.getColumnIndex(OpenableColumns.SIZE)
                    if (idx >= 0 && !c.isNull(idx)) {
                        val s = c.getLong(idx)
                        if (s > 0L) return s
                    }
                }
            }
        }
        runCatching {
            cr.openAssetFileDescriptor(uri, "r")?.use { afd ->
                if (afd.length > 0L) return afd.length
            }
        }
        return -1L
    }

    suspend fun decodeSafelyWithExif(
        context: Context,
        uri: Uri,
        maxEdgePx: Int = AVATAR_DECODE_MAX_EDGE_PX
    ): Result<Bitmap> = withContext(Dispatchers.IO) {
        val cr = context.contentResolver
        decodeSafelyWithExifInternal(
            sizeBytes = checkFileSizeBytes(context, uri),
            openStream = { cr.openInputStream(uri) },
            maxEdgePx = maxEdgePx
        )
    }

    internal fun decodeSafelyWithExifInternal(
        sizeBytes: Long,
        openStream: () -> InputStream?,
        maxEdgePx: Int = AVATAR_DECODE_MAX_EDGE_PX,
        decodeStreamFn: (InputStream, BitmapFactory.Options) -> Bitmap? = { stream, opts ->
            BitmapFactory.decodeStream(stream, null, opts)
        },
        readOrientationFn: (InputStream) -> Int = { stream ->
            ExifInterface(stream).getAttributeInt(
                ExifInterface.TAG_ORIENTATION,
                ExifInterface.ORIENTATION_NORMAL
            )
        }
    ): Result<Bitmap> = runCatching {
        if (sizeBytes > MAX_AVATAR_SOURCE_BYTES) {
            throw PhotoDecodeError.TooLarge
        }
        val orientation = runCatching {
            openStream()?.use(readOrientationFn)
        }.getOrNull() ?: ExifInterface.ORIENTATION_NORMAL

        val boundsOpts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        // BitmapFactory.decodeStream returns null when inJustDecodeBounds = true and only populates outWidth/outHeight.
        (openStream() ?: throw PhotoDecodeError.Unreadable).use { stream ->
            decodeStreamFn(stream, boundsOpts)
        }

        if (boundsOpts.outWidth <= 0 || boundsOpts.outHeight <= 0) {
            throw PhotoDecodeError.Unreadable
        }

        val sampleSize = AvatarCropMath.computeInSampleSize(
            boundsOpts.outWidth,
            boundsOpts.outHeight,
            maxEdgePx
        )
        val decoded = decodeSampledStreamWithOomRetry(openStream, sampleSize, decodeStreamFn)
            ?: throw PhotoDecodeError.Unreadable

        val matrix = exifMatrix(orientation)
        if (matrix == null) {
            decoded
        } else {
            try {
                val oriented = Bitmap.createBitmap(decoded, 0, 0, decoded.width, decoded.height, matrix, true)
                if (oriented !== decoded) {
                    decoded.recycle()
                }
                oriented
            } catch (_: OutOfMemoryError) {
                if (!decoded.isRecycled) decoded.recycle()
                throw PhotoDecodeError.TooLarge
            }
        }
    }

    private fun decodeSampledStreamWithOomRetry(
        openStream: () -> InputStream?,
        initialSampleSize: Int,
        decodeStreamFn: (InputStream, BitmapFactory.Options) -> Bitmap?
    ): Bitmap? {
        var sample = max(1, initialSampleSize)
        var attempts = 0
        while (attempts < 2) {
            val decodeOpts = BitmapFactory.Options().apply {
                inSampleSize = sample
                inPreferredConfig = Bitmap.Config.ARGB_8888
            }
            try {
                return openStream()?.use { stream ->
                    decodeStreamFn(stream, decodeOpts)
                }
            } catch (_: OutOfMemoryError) {
                attempts++
                if (attempts >= 2) throw PhotoDecodeError.TooLarge
                sample *= 2
            }
        }
        return null
    }

    /**
     * Renders the selected crop square cleanly into a 256×256 ARGB_8888 PNG and returns both the
     * Base64 string (`NO_WRAP`, <= 5 MB) and preview [Bitmap].
     */
    suspend fun exportSquarePng(
        source: Bitmap,
        bounds: CropBounds,
        outputSidePx: Int = AVATAR_OUTPUT_SIZE_PX
    ): Result<Pair<String, Bitmap>> = withContext(Dispatchers.IO) {
        runCatching {
            val outBmp = Bitmap.createBitmap(outputSidePx, outputSidePx, Bitmap.Config.ARGB_8888)
            val canvas = Canvas(outBmp)
            val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
            canvas.drawBitmap(
                source,
                bounds.toAndroidRect(),
                Rect(0, 0, outputSidePx, outputSidePx),
                paint
            )
            val baos = ByteArrayOutputStream()
            outBmp.compress(Bitmap.CompressFormat.PNG, 100, baos)
            val bytes = baos.toByteArray()
            if (bytes.size > MAX_AVATAR_UPLOAD_BYTES) {
                outBmp.recycle()
                throw PhotoDecodeError.ExportTooLarge
            }
            val b64 = Base64.encodeToString(bytes, Base64.NO_WRAP)
            b64 to outBmp
        }
    }

    /** Center-crops any non-square bitmap (e.g. AI generated output) to a square and scales to 256×256 PNG. */
    suspend fun centerCropToSquarePng(
        rawBytes: ByteArray,
        outputSidePx: Int = AVATAR_OUTPUT_SIZE_PX
    ): Result<Pair<String, Bitmap>> = withContext(Dispatchers.IO) {
        runCatching {
            val boundsOpts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, boundsOpts)
            if (boundsOpts.outWidth <= 0 || boundsOpts.outHeight <= 0) {
                throw PhotoDecodeError.Unreadable
            }
            val targetMaxEdge = max(outputSidePx * 2, 512)
            var sampleSize = AvatarCropMath.computeInSampleSize(
                boundsOpts.outWidth,
                boundsOpts.outHeight,
                targetMaxEdge
            )
            var decoded: Bitmap? = null
            var attempts = 0
            while (decoded == null && attempts < 2) {
                val decodeOpts = BitmapFactory.Options().apply {
                    inSampleSize = max(1, sampleSize)
                    inPreferredConfig = Bitmap.Config.ARGB_8888
                }
                try {
                    decoded = BitmapFactory.decodeByteArray(rawBytes, 0, rawBytes.size, decodeOpts)
                        ?: throw PhotoDecodeError.Unreadable
                } catch (_: OutOfMemoryError) {
                    attempts++
                    if (attempts >= 2) throw PhotoDecodeError.TooLarge
                    sampleSize *= 2
                }
            }
            val source = decoded ?: throw PhotoDecodeError.Unreadable
            try {
                val side = min(source.width, source.height)
                val left = (source.width - side) / 2
                val top = (source.height - side) / 2
                exportSquarePng(
                    source = source,
                    bounds = CropBounds(left, top, left + side, top + side),
                    outputSidePx = outputSidePx
                ).getOrThrow()
            } finally {
                if (!source.isRecycled) source.recycle()
            }
        }
    }

    private fun exifMatrix(orientation: Int): Matrix? {
        val m = Matrix()
        when (orientation) {
            ExifInterface.ORIENTATION_ROTATE_90 -> m.postRotate(90f)
            ExifInterface.ORIENTATION_ROTATE_180 -> m.postRotate(180f)
            ExifInterface.ORIENTATION_ROTATE_270 -> m.postRotate(270f)
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> m.postScale(-1f, 1f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> m.postScale(1f, -1f)
            ExifInterface.ORIENTATION_TRANSPOSE -> {
                m.postRotate(90f)
                m.postScale(-1f, 1f)
            }
            ExifInterface.ORIENTATION_TRANSVERSE -> {
                m.postRotate(270f)
                m.postScale(-1f, 1f)
            }
            else -> return null
        }
        return m
    }
}

/**
 * Shared 1:1 interactive avatar cropper (`272dp` circular viewport, `1.0x–5.0x` pan + pinch + zoom
 * scrubber, EXIF-corrected safe decode, `256×256` PNG export).
 *
 * Reusable across Bot Avatar, Group Avatar, and User Account Avatar flows.
 */
@Composable
fun AdjustPhotoScreen(
    imageUri: Uri,
    onDismiss: () -> Unit,
    onConfirm: (pngBase64: String, previewBitmap: Bitmap) -> Unit,
    modifier: Modifier = Modifier,
    onChooseAnother: (() -> Unit)? = null,
    shapeClipKey: String? = null,
    title: String? = null
) {
    val colors = RokBotPalette
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()

    val viewportDp = 272.dp
    val viewportPx = with(LocalDensity.current) { viewportDp.toPx() }

    var loadedBitmap by remember { mutableStateOf<Bitmap?>(null) }
    var isLoading by remember { mutableStateOf(true) }
    var isExporting by remember { mutableStateOf(false) }
    var errorMessage by remember { mutableStateOf<String?>(null) }

    val zoomAnim = remember(imageUri) { Animatable(MIN_CROP_ZOOM) }
    val offsetXAnim = remember(imageUri) { Animatable(0f) }
    val offsetYAnim = remember(imageUri) { Animatable(0f) }
    var isGesturing by remember(imageUri) { mutableStateOf(false) }
    var showZoomPill by remember(imageUri) { mutableStateOf(false) }
    var lastDetentZoom by remember(imageUri) { mutableFloatStateOf(MIN_CROP_ZOOM) }

    val zoom = zoomAnim.value
    val offsetX = offsetXAnim.value
    val offsetY = offsetYAnim.value

    BackHandler(enabled = !isExporting) {
        onDismiss()
    }

    LaunchedEffect(imageUri) {
        isLoading = true
        errorMessage = null
        val prev = loadedBitmap
        loadedBitmap = null
        if (prev != null && !prev.isRecycled) prev.recycle()

        AvatarPhotoLoader.decodeSafelyWithExif(context, imageUri)
            .onSuccess { bmp ->
                loadedBitmap = bmp
                zoomAnim.snapTo(MIN_CROP_ZOOM)
                offsetXAnim.snapTo(0f)
                offsetYAnim.snapTo(0f)
                lastDetentZoom = MIN_CROP_ZOOM
                isLoading = false
            }
            .onFailure { err ->
                errorMessage = when (err) {
                    is PhotoDecodeError -> if (isZh) err.messageZh else err.messageEn
                    else -> if (isZh) "无法打开此图片，请重新选择" else "Couldn't open this photo. Choose another."
                }
                isLoading = false
            }
    }

    LaunchedEffect(isGesturing, zoom) {
        if (isGesturing || abs(zoom - MIN_CROP_ZOOM) > 0.02f) {
            showZoomPill = true
        } else {
            delay(1100L)
            if (!isGesturing && abs(zoomAnim.value - MIN_CROP_ZOOM) <= 0.02f) {
                showZoomPill = false
            }
        }
    }

    DisposableEffect(Unit) {
        onDispose {
            val bmp = loadedBitmap
            if (bmp != null && !bmp.isRecycled) {
                bmp.recycle()
            }
        }
    }

    fun maybeFireOneXDetent(nextZoom: Float) {
        val wasAwayFromOne = lastDetentZoom > 1.03f || lastDetentZoom < 0.97f
        val isAtOne = abs(nextZoom - MIN_CROP_ZOOM) <= 0.02f
        if (wasAwayFromOne && isAtOne) {
            haptics.detent()
        }
        lastDetentZoom = nextZoom
    }

    suspend fun snapPoseImmediate(nextZoom: Float, nextOffsetX: Float, nextOffsetY: Float) {
        val bmp = loadedBitmap ?: return
        val (z, cx, cy) = AvatarCropMath.clampPose(
            imageWidth = bmp.width,
            imageHeight = bmp.height,
            zoom = nextZoom,
            offsetX = nextOffsetX,
            offsetY = nextOffsetY,
            viewportPx = viewportPx
        )
        zoomAnim.snapTo(z)
        offsetXAnim.snapTo(cx)
        offsetYAnim.snapTo(cy)
        maybeFireOneXDetent(z)
    }

    suspend fun springPoseTo(nextZoom: Float, nextOffsetX: Float, nextOffsetY: Float) {
        val bmp = loadedBitmap ?: return
        val (z, cx, cy) = AvatarCropMath.clampPose(
            imageWidth = bmp.width,
            imageHeight = bmp.height,
            zoom = nextZoom,
            offsetX = nextOffsetX,
            offsetY = nextOffsetY,
            viewportPx = viewportPx
        )
        maybeFireOneXDetent(z)
        val spec = spring<Float>(
            dampingRatio = Spring.DampingRatioMediumBouncy,
            stiffness = Spring.StiffnessMediumLow
        )
        kotlinx.coroutines.coroutineScope {
            launch { zoomAnim.animateTo(z, spec) }
            launch { offsetXAnim.animateTo(cx, spec) }
            launch { offsetYAnim.animateTo(cy, spec) }
        }
    }

    fun applyPose(nextZoom: Float, nextOffsetX: Float, nextOffsetY: Float) {
        scope.launch { snapPoseImmediate(nextZoom, nextOffsetX, nextOffsetY) }
    }

    val zoomStep = (MAX_CROP_ZOOM - MIN_CROP_ZOOM) * 0.10f // 10% step

    Surface(
        modifier = modifier.fillMaxSize(),
        color = colors.bgPaper
    ) {
        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .padding(horizontal = 16.dp, vertical = 12.dp),
            horizontalAlignment = Alignment.CenterHorizontally
        ) {
            // Top App Bar
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically
            ) {
                CircleIconButton(
                    icon = Icons.AutoMirrored.Rounded.ArrowBack,
                    contentDescription = tr("返回", "Back"),
                    onClick = { if (!isExporting) onDismiss() }
                )
                Spacer(Modifier.width(12.dp))
                Text(
                    text = title ?: tr("调整照片", "Adjust photo"),
                    color = colors.textPrimary,
                    fontSize = 18.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f)
                )
                Button(
                    enabled = loadedBitmap != null && !isLoading && !isExporting,
                    onClick = {
                        val bmp = loadedBitmap ?: return@Button
                        isExporting = true
                        scope.launch {
                            val bounds = AvatarCropMath.computeSourceCropBounds(
                                imageWidth = bmp.width,
                                imageHeight = bmp.height,
                                zoom = zoom,
                                offsetX = offsetX,
                                offsetY = offsetY,
                                viewportPx = viewportPx
                            )
                            AvatarPhotoLoader.exportSquarePng(bmp, bounds)
                                .onSuccess { (b64, preview) ->
                                    haptics.confirm()
                                    isExporting = false
                                    onConfirm(b64, preview)
                                }
                                .onFailure { err ->
                                    haptics.reject()
                                    isExporting = false
                                    errorMessage = when (err) {
                                        is PhotoDecodeError -> if (isZh) err.messageZh else err.messageEn
                                        else -> err.message ?: if (isZh) "裁剪失败" else "Crop failed"
                                    }
                                }
                        }
                    },
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.accent,
                        contentColor = colors.accentText
                    )
                ) {
                    if (isExporting) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 2.dp,
                            color = colors.accentText
                        )
                    } else {
                        Text(
                            text = tr("完成", "Done"),
                            fontWeight = FontWeight.SemiBold
                        )
                    }
                }
            }

            Spacer(Modifier.weight(1f))

            // 272dp Circular Crop Viewport with focal-point centroid zoom, rubber-band bounce-back & double-tap 1x<->2x
            val bmp = loadedBitmap
            Box(
                modifier = Modifier.size(viewportDp),
                contentAlignment = Alignment.Center
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .clip(CircleShape)
                        .background(colors.bgSurface2)
                        .border(BorderStroke(1.5.dp, colors.border), CircleShape)
                        .clipToBounds()
                        .pointerInput(bmp, viewportPx) {
                            if (bmp == null) return@pointerInput
                            detectTapGestures(
                                onDoubleTap = { tapOffset ->
                                    scope.launch {
                                        val curZoom = zoomAnim.value
                                        if (curZoom > 1.15f) {
                                            haptics.detent()
                                            springPoseTo(MIN_CROP_ZOOM, 0f, 0f)
                                        } else {
                                            haptics.tick()
                                            val targetZoom = 2.0f
                                            val factor = targetZoom / curZoom.coerceAtLeast(0.1f)
                                            val (nz, nx, ny) = AvatarCropMath.computeCentroidZoomPose(
                                                currentZoom = curZoom,
                                                currentOffsetX = offsetXAnim.value,
                                                currentOffsetY = offsetYAnim.value,
                                                gestureZoom = factor,
                                                panX = 0f,
                                                panY = 0f,
                                                centroidX = tapOffset.x,
                                                centroidY = tapOffset.y,
                                                viewportPx = viewportPx
                                            )
                                            springPoseTo(nz, nx, ny)
                                        }
                                    }
                                }
                            )
                        }
                        .pointerInput(bmp, viewportPx) {
                            if (bmp == null) return@pointerInput
                            awaitEachGesture {
                                awaitFirstDown(requireUnconsumed = false)
                                isGesturing = true
                                var rawZ = zoomAnim.value
                                var rawX = offsetXAnim.value
                                var rawY = offsetYAnim.value
                                do {
                                    val event = awaitPointerEvent()
                                    val canceled = event.changes.any { it.isConsumed }
                                    if (!canceled) {
                                        val gestureZoom = event.calculateZoom()
                                        val pan = event.calculatePan()
                                        val centroid = event.calculateCentroid(useCurrent = true)
                                        val hasTransform = gestureZoom != 1f || pan != Offset.Zero
                                        if (hasTransform) {
                                            val c = if (centroid == Offset.Unspecified) {
                                                Offset(viewportPx / 2f, viewportPx / 2f)
                                            } else {
                                                centroid
                                            }
                                            val (nz, nx, ny) = AvatarCropMath.computeCentroidZoomPose(
                                                currentZoom = rawZ,
                                                currentOffsetX = rawX,
                                                currentOffsetY = rawY,
                                                gestureZoom = gestureZoom,
                                                panX = pan.x,
                                                panY = pan.y,
                                                centroidX = c.x,
                                                centroidY = c.y,
                                                viewportPx = viewportPx,
                                                minZoom = 0.65f,
                                                maxZoom = MAX_CROP_ZOOM + 0.9f
                                            )
                                            rawZ = nz
                                            rawX = nx
                                            rawY = ny
                                            val (rbZ, rbX, rbY) = AvatarCropMath.rubberBandPose(
                                                imageWidth = bmp.width,
                                                imageHeight = bmp.height,
                                                rawZoom = rawZ,
                                                rawOffsetX = rawX,
                                                rawOffsetY = rawY,
                                                viewportPx = viewportPx
                                            )
                                            scope.launch {
                                                zoomAnim.snapTo(rbZ)
                                                offsetXAnim.snapTo(rbX)
                                                offsetYAnim.snapTo(rbY)
                                                maybeFireOneXDetent(rbZ)
                                            }
                                            event.changes.forEach { it.consume() }
                                        }
                                    }
                                } while (event.changes.any { it.pressed })
                                isGesturing = false
                                scope.launch {
                                    springPoseTo(zoomAnim.value, offsetXAnim.value, offsetYAnim.value)
                                }
                            }
                        },
                    contentAlignment = Alignment.Center
                ) {
                    when {
                        isLoading -> {
                            CircularProgressIndicator(
                                color = colors.textPrimary,
                                strokeWidth = 2.5.dp
                            )
                        }
                        bmp != null && !bmp.isRecycled -> {
                            val imageBitmap = remember(bmp) { bmp.asImageBitmap() }
                            val aspect = bmp.width.toFloat() / bmp.height.toFloat()
                            val baseWidthDp = if (aspect >= 1f) viewportDp * aspect else viewportDp
                            val baseHeightDp = if (aspect >= 1f) viewportDp else viewportDp / aspect
                            Image(
                                bitmap = imageBitmap,
                                contentDescription = tr("头像裁剪预览", "Avatar crop preview"),
                                contentScale = ContentScale.Crop,
                                modifier = Modifier
                                    .size(width = baseWidthDp, height = baseHeightDp)
                                    .graphicsLayer {
                                        scaleX = zoom
                                        scaleY = zoom
                                        translationX = offsetX
                                        translationY = offsetY
                                    }
                            )
                            if (!shapeClipKey.isNullOrBlank()) {
                                val silhouette = remember(shapeClipKey) {
                                    BotAvatarClipShape(normalizeShapeKey(shapeClipKey))
                                }
                                Box(
                                    modifier = Modifier
                                        .fillMaxSize()
                                        .border(1.dp, Color.White.copy(alpha = 0.45f), silhouette)
                                )
                            }
                        }
                        else -> {
                            Text(
                                text = errorMessage ?: tr("无法加载图片", "Couldn't load photo"),
                                color = colors.danger,
                                fontSize = 14.sp,
                                textAlign = TextAlign.Center,
                                modifier = Modifier.padding(24.dp)
                            )
                        }
                    }
                }

                // Floating % zoom readout pill
                androidx.compose.animation.AnimatedVisibility(
                    visible = showZoomPill && bmp != null && !isLoading,
                    enter = fadeIn(),
                    exit = fadeOut(),
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .padding(bottom = 12.dp)
                ) {
                    val pct = (zoom.coerceAtLeast(0.5f) * 100f).roundToInt()
                    Surface(
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = Color.Black.copy(alpha = 0.68f),
                        border = BorderStroke(1.dp, Color.White.copy(alpha = 0.16f))
                    ) {
                        Text(
                            text = "$pct%",
                            color = Color.White,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 4.dp)
                        )
                    }
                }
            }

            Spacer(Modifier.height(16.dp))

            Text(
                text = if (errorMessage != null && bmp != null) {
                    errorMessage!!
                } else {
                    tr("拖动调整位置，双指缩放", "Drag to reposition, pinch to zoom")
                },
                color = if (errorMessage != null && bmp != null) colors.danger else colors.textMuted,
                fontSize = 13.sp,
                textAlign = TextAlign.Center
            )

            Spacer(Modifier.height(16.dp))

            // Zoom Scrubber Bar (- / Slider / +)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                val zoomOutDesc = tr("缩小", "Zoom out")
                IconButton(
                    enabled = bmp != null && zoom > MIN_CROP_ZOOM + 0.01f && !isExporting,
                    onClick = {
                        haptics.tick()
                        applyPose(zoom - zoomStep, offsetX, offsetY)
                    },
                    modifier = Modifier.semantics { contentDescription = zoomOutDesc }
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Remove,
                        contentDescription = null,
                        tint = colors.textPrimary
                    )
                }

                val zoomSliderDesc = tr("缩放", "Zoom")
                Slider(
                    value = zoom.coerceIn(MIN_CROP_ZOOM, MAX_CROP_ZOOM),
                    onValueChange = { nextZ ->
                        val ratio = if (zoom > 0f) nextZ / zoom else 1f
                        applyPose(nextZ, offsetX * ratio, offsetY * ratio)
                    },
                    valueRange = MIN_CROP_ZOOM..MAX_CROP_ZOOM,
                    enabled = bmp != null && !isExporting,
                    colors = SliderDefaults.colors(
                        thumbColor = colors.accent,
                        activeTrackColor = colors.accent,
                        inactiveTrackColor = colors.bgSurface2
                    ),
                    modifier = Modifier
                        .weight(1f)
                        .semantics { contentDescription = zoomSliderDesc }
                )

                val zoomInDesc = tr("放大", "Zoom in")
                IconButton(
                    enabled = bmp != null && zoom < MAX_CROP_ZOOM - 0.01f && !isExporting,
                    onClick = {
                        haptics.tick()
                        applyPose(zoom + zoomStep, offsetX, offsetY)
                    },
                    modifier = Modifier.semantics { contentDescription = zoomInDesc }
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Add,
                        contentDescription = null,
                        tint = colors.textPrimary
                    )
                }
            }

            Spacer(Modifier.weight(1f))

            if (onChooseAnother != null) {
                OutlinedButton(
                    enabled = !isExporting,
                    onClick = {
                        haptics.lightClick()
                        onChooseAnother()
                    },
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    border = BorderStroke(1.dp, colors.border)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Image,
                        contentDescription = null,
                        tint = colors.textPrimary,
                        modifier = Modifier.size(18.dp)
                    )
                    Spacer(Modifier.width(8.dp))
                    Text(
                        text = tr("选择其他照片", "Choose another photo"),
                        color = colors.textPrimary,
                        fontWeight = FontWeight.Medium
                    )
                }
                Spacer(Modifier.height(8.dp))
            }
        }
    }
}
