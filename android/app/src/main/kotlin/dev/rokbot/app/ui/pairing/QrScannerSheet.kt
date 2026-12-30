package dev.rokbot.app.ui.pairing

import android.Manifest
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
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
import androidx.compose.material.icons.rounded.CameraAlt
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.FlashOff
import androidx.compose.material.icons.rounded.FlashOn
import androidx.compose.material.icons.rounded.PhotoLibrary
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.BlendMode
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.nativeCanvas
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.RGBLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.google.zxing.qrcode.QRCodeReader
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import java.net.URI
import java.util.EnumMap
import java.util.Locale
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Unified parser for Host QR codes & connect links across Android:
 * 1. `rokbot://connect?...` or `rokbot-local://connect?...`
 * 2. Raw `tailcat://connect/...` or `tc...` node link
 * 3. Raw `http://...` or `https://...` (normalized to origin, stripping `/admin`, `/web`, hash, trailing `/`)
 * 4. JSON object `{ url|host|hostUrl, tailcat|tailcatLink, username|user, password, auto }`
 */
object ConnectQrParser {
    private val RAW_TAILCAT_REGEX = Regex("^tc[A-Za-z0-9_-]{30,}$")

    fun parse(raw: String?): ConnectDeepLinkParams? {
        val trimmed = raw?.trim().orEmpty()
        if (trimmed.isEmpty()) return null

        // 1. Deep-link connect URI
        ConnectDeepLink.parse(trimmed)?.let { return it }

        val lower = trimmed.lowercase(Locale.US)

        // 2. Raw Tailcat link or node token
        if (lower.startsWith("tailcat://connect/") || RAW_TAILCAT_REGEX.matches(trimmed)) {
            return ConnectDeepLinkParams(url = trimmed, tailcat = trimmed)
        }

        // 3. Raw HTTP/HTTPS URL -> strip /admin, /web, query, fragment
        if (lower.startsWith("http://") || lower.startsWith("https://")) {
            val normalized = normalizeHttpOrigin(trimmed) ?: return null
            return ConnectDeepLinkParams(url = normalized)
        }

        // 4. JSON payload
        if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
            val json = runCatching {
                Json.parseToJsonElement(trimmed).jsonObject
            }.getOrNull() ?: return null
            fun JsonObject.strOrNull(key: String): String? =
                (this[key] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() }
            val rawUrl = listOf("url", "host", "hostUrl")
                .firstNotNullOfOrNull { key -> json.strOrNull(key) }
            val normalizedUrl = rawUrl?.let { u ->
                val ul = u.lowercase(Locale.US)
                when {
                    ul.startsWith("http://") || ul.startsWith("https://") -> normalizeHttpOrigin(u)
                    ul.startsWith("tailcat://connect/") || RAW_TAILCAT_REGEX.matches(u) -> u
                    else -> null
                }
            }
            val tailcat = listOf("tailcat", "tailcatLink")
                .firstNotNullOfOrNull { key -> json.strOrNull(key) }
            if (normalizedUrl.isNullOrBlank() && tailcat.isNullOrBlank()) return null

            val username = listOf("username", "user")
                .firstNotNullOfOrNull { key -> json.strOrNull(key) }
            val password = (json["password"] as? JsonPrimitive)?.takeIf { it.isString }?.contentOrNull?.takeIf { it.isNotEmpty() }
            val autoPrim = json["auto"] as? JsonPrimitive
            val autoPair = when {
                autoPrim == null -> false
                autoPrim.isString -> autoPrim.contentOrNull?.trim()?.lowercase(Locale.US) in setOf("1", "true", "yes")
                else -> autoPrim.booleanOrNull ?: ((autoPrim.intOrNull ?: 0) != 0)
            }
            val theme = json.strOrNull("theme")?.lowercase(Locale.US)
                ?.takeIf { it in setOf("light", "dark", "auto") }

            return ConnectDeepLinkParams(
                url = normalizedUrl,
                tailcat = tailcat,
                username = username,
                password = password,
                autoPair = autoPair,
                theme = theme
            )
        }

        return null
    }

    /**
     * Prefers a non-loopback HTTP/HTTPS URL; otherwise prefers Tailcat when present (so a phone
     * scanning a Host whose publicUrl is `http://127.0.0.1:8000` still connects via Tailcat).
     */
    fun choosePreferredHost(params: ConnectDeepLinkParams): String? {
        val url = params.url?.trim()?.takeIf { it.isNotEmpty() }
        val tailcat = params.tailcat?.trim()?.takeIf { it.isNotEmpty() }
        if (url != null && !isLoopbackUrl(url)) return url
        if (tailcat != null) return tailcat
        return url
    }

    private fun isLoopbackUrl(rawUrl: String): Boolean {
        val uri = runCatching { URI.create(rawUrl) }.getOrNull() ?: return false
        val host = uri.host?.trim('[', ']')?.lowercase(Locale.US) ?: return false
        return host == "127.0.0.1" || host == "localhost" || host == "::1"
    }

    private fun normalizeHttpOrigin(rawUrl: String): String? {
        val uri = runCatching { URI.create(rawUrl) }.getOrNull() ?: return null
        val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
        if (scheme != "http" && scheme != "https") return null
        val host = uri.host ?: return null
        val portPart = if (uri.port > 0) ":${uri.port}" else ""
        val path = uri.rawPath.orEmpty().trimEnd('/')
        val lowerPath = path.lowercase(Locale.US)
        val keepPath = when {
            path.isEmpty() -> ""
            lowerPath == "/admin" || lowerPath.startsWith("/admin/") -> ""
            lowerPath == "/web" || lowerPath.startsWith("/web/") -> ""
            else -> path
        }
        return "$scheme://$host$portPart$keepPath"
    }
}

/**
 * Pure offline ZXing QR decoder (zero Google Play Services dependency).
 */
object QrCodeDecoder {
    private fun hints(): Map<DecodeHintType, Any> =
        EnumMap<DecodeHintType, Any>(DecodeHintType::class.java).apply {
            put(DecodeHintType.TRY_HARDER, true)
            put(DecodeHintType.CHARACTER_SET, "UTF-8")
        }

    fun decodeYuv(yPlane: ByteArray, width: Int, height: Int, rowStride: Int): String? {
        if (width <= 0 || height <= 0 || yPlane.isEmpty()) return null
        val compact = if (rowStride == width && yPlane.size >= width * height) {
            yPlane
        } else {
            val out = ByteArray(width * height)
            for (row in 0 until height) {
                val srcOffset = row * rowStride
                if (srcOffset + width > yPlane.size) return null
                System.arraycopy(yPlane, srcOffset, out, row * width, width)
            }
            out
        }
        decodeLuminance(compact, width, height)?.let { return it }

        // Retry rotated 90° clockwise for portrait camera frames
        val rotated = ByteArray(width * height)
        for (y in 0 until height) {
            val rowStart = y * width
            for (x in 0 until width) {
                rotated[x * height + (height - 1 - y)] = compact[rowStart + x]
            }
        }
        return decodeLuminance(rotated, height, width)
    }

    private fun decodeLuminance(data: ByteArray, width: Int, height: Int): String? {
        return runCatching {
            val source = PlanarYUVLuminanceSource(data, width, height, 0, 0, width, height, false)
            val bitmap = BinaryBitmap(HybridBinarizer(source))
            QRCodeReader().decode(bitmap, hints()).text?.trim()?.takeIf { it.isNotEmpty() }
        }.getOrNull()
    }

    fun decodeBitmap(bitmap: Bitmap): String? {
        val maxSide = 1600
        val w = bitmap.width
        val h = bitmap.height
        if (w <= 0 || h <= 0) return null
        val scaled = if (max(w, h) > maxSide) {
            val ratio = maxSide.toFloat() / max(w, h).toFloat()
            val nw = max(1, (w * ratio).roundToInt())
            val nh = max(1, (h * ratio).roundToInt())
            Bitmap.createScaledBitmap(bitmap, nw, nh, true)
        } else {
            bitmap
        }
        return try {
            val pixels = IntArray(scaled.width * scaled.height)
            scaled.getPixels(pixels, 0, scaled.width, 0, 0, scaled.width, scaled.height)
            val source = RGBLuminanceSource(scaled.width, scaled.height, pixels)
            val binary = BinaryBitmap(HybridBinarizer(source))
            QRCodeReader().decode(binary, hints()).text?.trim()?.takeIf { it.isNotEmpty() }
        } catch (_: Throwable) {
            null
        } finally {
            if (scaled !== bitmap) scaled.recycle()
        }
    }
}

@Composable
fun QrScannerDialog(
    onDismiss: () -> Unit,
    onScanned: (String) -> Unit
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val isZh = LocalIsChinese.current
    val scope = rememberCoroutineScope()

    var hasPermission by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) ==
                PackageManager.PERMISSION_GRANTED
        )
    }
    var permissionRequested by remember { mutableStateOf(false) }
    var torchOn by remember { mutableStateOf(false) }
    var cameraRef by remember { mutableStateOf<Camera?>(null) }
    var galleryError by remember { mutableStateOf<String?>(null) }
    val firedOnce = remember { AtomicBoolean(false) }

    val permissionLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.RequestPermission()
    ) { granted ->
        hasPermission = granted
    }

    val galleryLauncher = rememberLauncherForActivityResult(
        contract = ActivityResultContracts.GetContent()
    ) { uri ->
        if (uri == null) return@rememberLauncherForActivityResult
        galleryError = null
        scope.launch {
            val decoded = withContext(Dispatchers.IO) {
                runCatching {
                    val cr = context.contentResolver
                    val boundsOpts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                    cr.openInputStream(uri)?.use { stream ->
                        BitmapFactory.decodeStream(stream, null, boundsOpts)
                    }
                    if (boundsOpts.outWidth <= 0 || boundsOpts.outHeight <= 0) return@runCatching null
                    var sampleSize = 1
                    val maxDim = maxOf(boundsOpts.outWidth, boundsOpts.outHeight)
                    while (maxDim / (sampleSize * 2) >= 1600) {
                        sampleSize *= 2
                    }
                    val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
                    cr.openInputStream(uri)?.use { stream ->
                        val bmp = BitmapFactory.decodeStream(stream, null, decodeOpts) ?: return@use null
                        try {
                            QrCodeDecoder.decodeBitmap(bmp)
                        } finally {
                            if (!bmp.isRecycled) bmp.recycle()
                        }
                    }
                }.getOrNull()
            }
            if (!decoded.isNullOrBlank()) {
                if (firedOnce.compareAndSet(false, true)) {
                    onScanned(decoded)
                }
            } else {
                galleryError = if (isZh) "图片中未识别到二维码" else "No QR code found in image"
            }
        }
    }

    LaunchedEffect(Unit) {
        if (!hasPermission && !permissionRequested) {
            permissionRequested = true
            permissionLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false
        )
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black)
        ) {
            if (hasPermission) {
                val previewView = remember {
                    PreviewView(context).apply {
                        scaleType = PreviewView.ScaleType.FILL_CENTER
                    }
                }
                val executor = remember { Executors.newSingleThreadExecutor() }

                DisposableEffect(lifecycleOwner, previewView) {
                    val providerFuture = ProcessCameraProvider.getInstance(context)
                    var provider: ProcessCameraProvider? = null
                    val listener = Runnable {
                        runCatching {
                            val p = providerFuture.get()
                            provider = p
                            val preview = Preview.Builder().build().also {
                                it.setSurfaceProvider(previewView.surfaceProvider)
                            }
                            val analysis = ImageAnalysis.Builder()
                                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                                .build()
                            analysis.setAnalyzer(executor) { imageProxy ->
                                try {
                                    if (!firedOnce.get()) {
                                        val plane = imageProxy.planes.firstOrNull()
                                        if (plane != null) {
                                            val buf = plane.buffer
                                            val bytes = ByteArray(buf.remaining())
                                            buf.get(bytes)
                                            val result = QrCodeDecoder.decodeYuv(
                                                yPlane = bytes,
                                                width = imageProxy.width,
                                                height = imageProxy.height,
                                                rowStride = plane.rowStride
                                            )
                                            if (!result.isNullOrBlank() && firedOnce.compareAndSet(false, true)) {
                                                previewView.post { onScanned(result) }
                                            }
                                        }
                                    }
                                } finally {
                                    imageProxy.close()
                                }
                            }
                            p.unbindAll()
                            val cam = p.bindToLifecycle(
                                lifecycleOwner,
                                CameraSelector.DEFAULT_BACK_CAMERA,
                                preview,
                                analysis
                            )
                            cameraRef = cam
                        }
                    }
                    providerFuture.addListener(listener, ContextCompat.getMainExecutor(context))
                    onDispose {
                        runCatching { provider?.unbindAll() }
                        cameraRef = null
                        executor.shutdown()
                    }
                }

                AndroidView(
                    factory = { previewView },
                    modifier = Modifier.fillMaxSize()
                )

                // Viewfinder overlay
                Canvas(modifier = Modifier.fillMaxSize()) {
                    val frameSize = min(size.width, size.height) * 0.66f
                    val left = (size.width - frameSize) / 2f
                    val top = (size.height - frameSize) / 2f - 24f
                    val cornerRadius = 22.dp.toPx()

                    with(drawContext.canvas.nativeCanvas) {
                        val checkpoint = saveLayer(null, null)
                        drawRect(color = Color.Black.copy(alpha = 0.56f))
                        drawRoundRect(
                            color = Color.Transparent,
                            topLeft = Offset(left, top),
                            size = Size(frameSize, frameSize),
                            cornerRadius = CornerRadius(cornerRadius, cornerRadius),
                            blendMode = BlendMode.Clear
                        )
                        restoreToCount(checkpoint)
                    }

                    val strokeWidth = 3.5.dp.toPx()
                    val bracketLen = 28.dp.toPx()
                    val color = Color.White
                    // Top-left
                    drawLine(color, Offset(left, top + bracketLen), Offset(left, top + cornerRadius), strokeWidth, StrokeCap.Round)
                    drawArc(color, 180f, 90f, false, Offset(left, top), Size(cornerRadius * 2, cornerRadius * 2), style = Stroke(strokeWidth, cap = StrokeCap.Round))
                    drawLine(color, Offset(left + cornerRadius, top), Offset(left + bracketLen, top), strokeWidth, StrokeCap.Round)
                    // Top-right
                    val right = left + frameSize
                    drawLine(color, Offset(right - bracketLen, top), Offset(right - cornerRadius, top), strokeWidth, StrokeCap.Round)
                    drawArc(color, 270f, 90f, false, Offset(right - cornerRadius * 2, top), Size(cornerRadius * 2, cornerRadius * 2), style = Stroke(strokeWidth, cap = StrokeCap.Round))
                    drawLine(color, Offset(right, top + cornerRadius), Offset(right, top + bracketLen), strokeWidth, StrokeCap.Round)
                    // Bottom-left
                    val bottom = top + frameSize
                    drawLine(color, Offset(left, bottom - bracketLen), Offset(left, bottom - cornerRadius), strokeWidth, StrokeCap.Round)
                    drawArc(color, 90f, 90f, false, Offset(left, bottom - cornerRadius * 2), Size(cornerRadius * 2, cornerRadius * 2), style = Stroke(strokeWidth, cap = StrokeCap.Round))
                    drawLine(color, Offset(left + cornerRadius, bottom), Offset(left + bracketLen, bottom), strokeWidth, StrokeCap.Round)
                    // Bottom-right
                    drawLine(color, Offset(right - bracketLen, bottom), Offset(right - cornerRadius, bottom), strokeWidth, StrokeCap.Round)
                    drawArc(color, 0f, 90f, false, Offset(right - cornerRadius * 2, bottom - cornerRadius * 2), Size(cornerRadius * 2, cornerRadius * 2), style = Stroke(strokeWidth, cap = StrokeCap.Round))
                    drawLine(color, Offset(right, bottom - cornerRadius), Offset(right, bottom - bracketLen), strokeWidth, StrokeCap.Round)
                }

                Column(
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .navigationBarsPadding()
                        .padding(horizontal = 24.dp, vertical = 36.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(12.dp)
                ) {
                    Text(
                        text = tr("将取景框对准 Host 页面二维码", "Align the Host QR code within the frame"),
                        color = Color.White,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.Medium,
                        textAlign = TextAlign.Center
                    )
                    if (!galleryError.isNullOrBlank()) {
                        Text(
                            text = galleryError.orEmpty(),
                            color = Color(0xFFFF8A80),
                            fontSize = 13.sp,
                            textAlign = TextAlign.Center
                        )
                    }
                    Surface(
                        onClick = { galleryLauncher.launch("image/*") },
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = Color.White.copy(alpha = 0.16f),
                        border = BorderStroke(1.dp, Color.White.copy(alpha = 0.25f))
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 18.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            Icon(Icons.Rounded.PhotoLibrary, contentDescription = null, tint = Color.White, modifier = Modifier.size(18.dp))
                            Text(tr("从相册选择二维码", "Choose QR from gallery"), color = Color.White, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold)
                        }
                    }
                }
            } else {
                // Permission-denied fallback card
                Column(
                    modifier = Modifier
                        .align(Alignment.Center)
                        .padding(horizontal = 28.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(14.dp)
                ) {
                    Surface(
                        shape = CircleShape,
                        color = Color.White.copy(alpha = 0.12f),
                        modifier = Modifier.size(64.dp)
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(Icons.Rounded.CameraAlt, contentDescription = null, tint = Color.White, modifier = Modifier.size(30.dp))
                        }
                    }
                    Text(
                        text = tr("需要相机权限以扫描二维码", "Camera permission required"),
                        color = Color.White,
                        fontSize = 17.sp,
                        fontWeight = FontWeight.Bold,
                        textAlign = TextAlign.Center
                    )
                    Text(
                        text = tr("也可以直接从相册中选择 Host 连接二维码图片。", "You can also select a Host QR code screenshot from your gallery."),
                        color = Color.White.copy(alpha = 0.72f),
                        fontSize = 13.5.sp,
                        textAlign = TextAlign.Center
                    )
                    if (!galleryError.isNullOrBlank()) {
                        Text(
                            text = galleryError.orEmpty(),
                            color = Color(0xFFFF8A80),
                            fontSize = 13.sp,
                            textAlign = TextAlign.Center
                        )
                    }
                    Button(
                        onClick = { permissionLauncher.launch(Manifest.permission.CAMERA) },
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        colors = ButtonDefaults.buttonColors(containerColor = Color.White, contentColor = Color.Black),
                        modifier = Modifier.fillMaxWidth().height(46.dp)
                    ) {
                        Text(tr("授予相机权限", "Grant camera permission"), fontWeight = FontWeight.SemiBold)
                    }
                    OutlinedButton(
                        onClick = { galleryLauncher.launch("image/*") },
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        border = BorderStroke(1.dp, Color.White.copy(alpha = 0.35f)),
                        colors = ButtonDefaults.outlinedButtonColors(contentColor = Color.White),
                        modifier = Modifier.fillMaxWidth().height(46.dp)
                    ) {
                        Icon(Icons.Rounded.PhotoLibrary, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(8.dp))
                        Text(tr("从相册选择二维码", "Choose QR from gallery"), fontWeight = FontWeight.SemiBold)
                    }
                }
            }

            // Top bar: Close & Torch
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .statusBarsPadding()
                    .padding(horizontal = 14.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                IconButton(
                    onClick = onDismiss,
                    modifier = Modifier
                        .size(40.dp)
                        .background(Color.Black.copy(alpha = 0.45f), CircleShape)
                ) {
                    Icon(Icons.Rounded.Close, contentDescription = tr("关闭", "Close"), tint = Color.White)
                }
                Spacer(Modifier.weight(1f))
                if (hasPermission && cameraRef != null) {
                    IconButton(
                        onClick = {
                            val next = !torchOn
                            torchOn = next
                            cameraRef?.cameraControl?.enableTorch(next)
                        },
                        modifier = Modifier
                            .size(40.dp)
                            .background(Color.Black.copy(alpha = 0.45f), CircleShape)
                    ) {
                        Icon(
                            imageVector = if (torchOn) Icons.Rounded.FlashOn else Icons.Rounded.FlashOff,
                            contentDescription = tr("闪光灯", "Torch"),
                            tint = Color.White
                        )
                    }
                }
            }
        }
    }
}
