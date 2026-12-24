package dev.rokbot.app.ui.chat

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas as AndroidCanvas
import android.graphics.Paint as AndroidPaint
import android.graphics.Path as AndroidPath
import android.graphics.Rect as AndroidRect
import android.net.Uri
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectDragGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.Undo
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import dev.rokbot.app.ui.components.AvatarPhotoLoader
import dev.rokbot.app.ui.components.CircleIconButton
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.pressableScale
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.RokBotSandTokens
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import kotlin.math.min
import kotlin.math.roundToInt

enum class ImageCropAspect(val labelZh: String, val labelEn: String, val ratio: Float?) {
    ORIGINAL("原图", "Original", null),
    SQUARE("1:1", "1:1", 1f),
    LANDSCAPE_4_3("4:3", "4:3", 4f / 3f),
    PORTRAIT_3_4("3:4", "3:4", 3f / 4f)
}

internal data class MarkupStroke(
    val normalizedPoints: List<Offset>,
    val color: Color,
    val widthRatio: Float
)

internal fun computeAspectCropRect(
    width: Int,
    height: Int,
    aspectRatio: Float?
): AndroidRect {
    if (width <= 0 || height <= 0) return AndroidRect(0, 0, 1, 1)
    if (aspectRatio == null || aspectRatio <= 0f) return AndroidRect(0, 0, width, height)
    val currentRatio = width.toFloat() / height.toFloat()
    return if (currentRatio > aspectRatio) {
        val targetW = (height * aspectRatio).roundToInt().coerceIn(1, width)
        val left = (width - targetW) / 2
        AndroidRect(left, 0, left + targetW, height)
    } else {
        val targetH = (width / aspectRatio).roundToInt().coerceIn(1, height)
        val top = (height - targetH) / 2
        AndroidRect(0, top, width, top + targetH)
    }
}

private val MARKUP_COLORS = listOf(
    Color(0xFFE5484D),
    Color(0xFF006CEB),
    Color(0xFF3FA266),
    Color(0xFFE09B24),
    Color(0xFFFFFFFF),
    Color(0xFF141414)
)

/**
 * Basic Image Markup & Crop editor sheet before sending image attachments:
 * - Freehand pen annotation with color swatches, undo & clear
 * - Aspect crop presets (Original / 1:1 / 4:3 / 3:4)
 * - Exports flattened PNG into cache dir and returns a local [Uri]
 */
@Composable
fun ImageMarkupSheet(
    sourceUri: Uri,
    onDismiss: () -> Unit,
    onApply: (Uri) -> Unit
) {
    val context = LocalContext.current
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()

    var sourceBitmap by remember(sourceUri) { mutableStateOf<Bitmap?>(null) }
    var isLoading by remember(sourceUri) { mutableStateOf(true) }
    var isExporting by remember { mutableStateOf(false) }
    var selectedAspect by remember { mutableStateOf(ImageCropAspect.ORIGINAL) }
    var selectedColor by remember { mutableStateOf(MARKUP_COLORS.first()) }
    val strokes = remember(sourceUri) { mutableStateListOf<MarkupStroke>() }
    var activePoints by remember { mutableStateOf<List<Offset>>(emptyList()) }
    var canvasSize by remember { mutableStateOf(IntSize.Zero) }

    LaunchedEffect(sourceUri) {
        isLoading = true
        val prev = sourceBitmap
        sourceBitmap = null
        if (prev != null && !prev.isRecycled) prev.recycle()
        AvatarPhotoLoader.decodeSafelyWithExif(context, sourceUri, maxEdgePx = 2048)
            .onSuccess { bmp ->
                sourceBitmap = bmp
                isLoading = false
            }
            .onFailure {
                isLoading = false
            }
    }

    DisposableEffect(Unit) {
        onDispose {
            val bmp = sourceBitmap
            if (bmp != null && !bmp.isRecycled) bmp.recycle()
        }
    }

    Dialog(
        onDismissRequest = { if (!isExporting) onDismiss() },
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            dismissOnBackPress = !isExporting,
            dismissOnClickOutside = false
        )
    ) {
        BackHandler(enabled = !isExporting) { onDismiss() }
        Surface(
            modifier = Modifier.fillMaxSize(),
            color = Color(0xFF0E0E10)
        ) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .statusBarsPadding()
                    .navigationBarsPadding()
                    .padding(horizontal = 14.dp, vertical = 10.dp)
            ) {
                // Top Bar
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
                        text = tr("标注与裁剪", "Markup & Crop"),
                        color = Color.White,
                        fontSize = 18.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.weight(1f)
                    )
                    if (strokes.isNotEmpty()) {
                        IconButton(
                            enabled = !isExporting,
                            onClick = {
                                haptics.tick()
                                strokes.removeAt(strokes.lastIndex)
                            }
                        ) {
                            Icon(
                                imageVector = Icons.AutoMirrored.Rounded.Undo,
                                contentDescription = tr("撤销", "Undo"),
                                tint = Color.White
                            )
                        }
                        IconButton(
                            enabled = !isExporting,
                            onClick = {
                                haptics.tick()
                                strokes.clear()
                            }
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.DeleteOutline,
                                contentDescription = tr("清空", "Clear"),
                                tint = Color.White.copy(alpha = 0.8f)
                            )
                        }
                    }
                    Button(
                        enabled = sourceBitmap != null && !isLoading && !isExporting,
                        shape = SquircleShape(RokBotRadius.pill),
                        colors = ButtonDefaults.buttonColors(
                            containerColor = sand.blueAccent,
                            contentColor = Color.White
                        ),
                        modifier = Modifier.pressableScale(enabled = !isExporting),
                        onClick = {
                            val bmp = sourceBitmap ?: return@Button
                            isExporting = true
                            scope.launch {
                                val exported = exportMarkedUpImage(
                                    context = context,
                                    source = bmp,
                                    aspect = selectedAspect,
                                    strokes = strokes.toList()
                                )
                                isExporting = false
                                if (exported != null) {
                                    haptics.confirm()
                                    onApply(exported)
                                } else {
                                    haptics.reject()
                                }
                            }
                        }
                    ) {
                        if (isExporting) {
                            CircularProgressIndicator(
                                color = Color.White,
                                strokeWidth = 2.dp,
                                modifier = Modifier.size(16.dp)
                            )
                        } else {
                            Text(tr("应用", "Apply"), fontWeight = FontWeight.SemiBold)
                        }
                    }
                }

                // Image Stage
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .padding(vertical = 12.dp),
                    contentAlignment = Alignment.Center
                ) {
                    val bmp = sourceBitmap
                    when {
                        isLoading -> CircularProgressIndicator(color = Color.White)
                        bmp == null -> Text(
                            text = tr("无法加载图片", "Couldn't load image"),
                            color = Color.White.copy(alpha = 0.7f)
                        )
                        else -> {
                            val cropRect = remember(bmp.width, bmp.height, selectedAspect) {
                                computeAspectCropRect(bmp.width, bmp.height, selectedAspect.ratio)
                            }
                            val stageAspect = cropRect.width().toFloat() / cropRect.height().toFloat().coerceAtLeast(1f)
                            val imageBmp = remember(bmp) { bmp.asImageBitmap() }
                            Box(
                                modifier = Modifier
                                    .aspectRatio(stageAspect)
                                    .clip(SquircleShape(14.dp))
                                    .border(1.dp, Color.White.copy(alpha = 0.18f), SquircleShape(14.dp))
                                    .onSizeChanged { canvasSize = it }
                                    .pointerInput(selectedColor, canvasSize) {
                                        if (canvasSize.width <= 0 || canvasSize.height <= 0) return@pointerInput
                                        detectDragGestures(
                                            onDragStart = { start ->
                                                val norm = Offset(
                                                    (start.x / canvasSize.width).coerceIn(0f, 1f),
                                                    (start.y / canvasSize.height).coerceIn(0f, 1f)
                                                )
                                                activePoints = listOf(norm)
                                            },
                                            onDrag = { change, _ ->
                                                change.consume()
                                                val norm = Offset(
                                                    (change.position.x / canvasSize.width).coerceIn(0f, 1f),
                                                    (change.position.y / canvasSize.height).coerceIn(0f, 1f)
                                                )
                                                activePoints = activePoints + norm
                                            },
                                            onDragEnd = {
                                                if (activePoints.size >= 2) {
                                                    strokes.add(
                                                        MarkupStroke(
                                                            normalizedPoints = activePoints,
                                                            color = selectedColor,
                                                            widthRatio = 0.0085f
                                                        )
                                                    )
                                                }
                                                activePoints = emptyList()
                                            },
                                            onDragCancel = { activePoints = emptyList() }
                                        )
                                    }
                            ) {
                                Image(
                                    bitmap = imageBmp,
                                    contentDescription = null,
                                    contentScale = ContentScale.Crop,
                                    modifier = Modifier.fillMaxSize()
                                )
                                Canvas(modifier = Modifier.fillMaxSize()) {
                                    fun drawStroke(pts: List<Offset>, color: Color, widthRatio: Float) {
                                        if (pts.size < 2) return
                                        val path = Path()
                                        path.moveTo(pts.first().x * size.width, pts.first().y * size.height)
                                        for (i in 1 until pts.size) {
                                            path.lineTo(pts[i].x * size.width, pts[i].y * size.height)
                                        }
                                        drawPath(
                                            path = path,
                                            color = color,
                                            style = Stroke(
                                                width = (min(size.width, size.height) * widthRatio).coerceAtLeast(4f),
                                                cap = StrokeCap.Round,
                                                join = StrokeJoin.Round
                                            )
                                        )
                                    }
                                    strokes.forEach { st -> drawStroke(st.normalizedPoints, st.color, st.widthRatio) }
                                    if (activePoints.size >= 2) {
                                        drawStroke(activePoints, selectedColor, 0.0085f)
                                    }
                                }
                            }
                        }
                    }
                }

                // Bottom Controls: Crop aspect chips + pen colors
                Surface(
                    shape = SquircleShape(RokBotRadius.card),
                    color = Color(0xFF1C1C20),
                    border = BorderStroke(1.dp, Color.White.copy(alpha = 0.12f)),
                    modifier = Modifier.fillMaxWidth()
                ) {
                    Column(
                        modifier = Modifier.padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            ImageCropAspect.entries.forEach { aspect ->
                                val active = aspect == selectedAspect
                                Surface(
                                    onClick = {
                                        haptics.detent()
                                        selectedAspect = aspect
                                    },
                                    shape = SquircleShape(RokBotRadius.pill),
                                    color = if (active) sand.blueAccent else Color(0xFF2B2B30),
                                    modifier = Modifier.weight(1f)
                                ) {
                                    Box(
                                        modifier = Modifier.padding(vertical = 7.dp),
                                        contentAlignment = Alignment.Center
                                    ) {
                                        Text(
                                            text = if (isZh) aspect.labelZh else aspect.labelEn,
                                            color = Color.White,
                                            fontSize = 12.sp,
                                            fontWeight = if (active) FontWeight.SemiBold else FontWeight.Normal
                                        )
                                    }
                                }
                            }
                        }

                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceEvenly,
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Draw,
                                contentDescription = null,
                                tint = Color.White.copy(alpha = 0.72f),
                                modifier = Modifier.size(18.dp)
                            )
                            MARKUP_COLORS.forEach { swatch ->
                                val chosen = swatch == selectedColor
                                Box(
                                    modifier = Modifier
                                        .size(if (chosen) 30.dp else 24.dp)
                                        .clip(CircleShape)
                                        .background(swatch)
                                        .border(
                                            width = if (chosen) 2.5.dp else 1.dp,
                                            color = if (chosen) Color.White else Color.White.copy(alpha = 0.3f),
                                            shape = CircleShape
                                        )
                                        .clickable {
                                            haptics.detent()
                                            selectedColor = swatch
                                        }
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

private suspend fun exportMarkedUpImage(
    context: Context,
    source: Bitmap,
    aspect: ImageCropAspect,
    strokes: List<MarkupStroke>
): Uri? = withContext(Dispatchers.IO) {
    runCatching {
        val cropRect = computeAspectCropRect(source.width, source.height, aspect.ratio)
        val outW = cropRect.width().coerceAtLeast(1)
        val outH = cropRect.height().coerceAtLeast(1)
        val outBmp = Bitmap.createBitmap(outW, outH, Bitmap.Config.ARGB_8888)
        val canvas = AndroidCanvas(outBmp)
        val bmpPaint = AndroidPaint(AndroidPaint.ANTI_ALIAS_FLAG or AndroidPaint.FILTER_BITMAP_FLAG)
        canvas.drawBitmap(source, cropRect, AndroidRect(0, 0, outW, outH), bmpPaint)

        val strokePaint = AndroidPaint(AndroidPaint.ANTI_ALIAS_FLAG).apply {
            style = AndroidPaint.Style.STROKE
            strokeCap = AndroidPaint.Cap.ROUND
            strokeJoin = AndroidPaint.Join.ROUND
        }
        val minDim = min(outW, outH).toFloat()
        for (s in strokes) {
            if (s.normalizedPoints.size < 2) continue
            strokePaint.color = s.color.toArgb()
            strokePaint.strokeWidth = (minDim * s.widthRatio).coerceAtLeast(4f)
            val p = AndroidPath()
            val first = s.normalizedPoints.first()
            p.moveTo(first.x * outW, first.y * outH)
            for (i in 1 until s.normalizedPoints.size) {
                val pt = s.normalizedPoints[i]
                p.lineTo(pt.x * outW, pt.y * outH)
            }
            canvas.drawPath(p, strokePaint)
        }

        val outFile = File(context.cacheDir, "rokbot_markup_${System.currentTimeMillis()}.png")
        FileOutputStream(outFile).use { fos ->
            outBmp.compress(Bitmap.CompressFormat.PNG, 95, fos)
        }
        outBmp.recycle()
        Uri.fromFile(outFile)
    }.getOrNull()
}
