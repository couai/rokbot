package dev.rokbot.app.ui.chat

import android.content.Context
import android.content.Intent
import android.graphics.BitmapFactory
import android.net.Uri
import android.util.Base64
import android.view.TextureView
import android.view.ViewGroup
import android.widget.Toast
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Forward
import androidx.compose.material.icons.automirrored.rounded.VolumeUp
import androidx.compose.material.icons.rounded.ArrowUpward
import androidx.compose.material.icons.rounded.Call
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.Download
import androidx.compose.material.icons.rounded.Edit
import androidx.compose.material.icons.rounded.MicNone
import androidx.compose.material.icons.rounded.MoreHoriz
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Share
import androidx.compose.material.icons.rounded.VolumeOff
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.RectangleShape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsControllerCompat
import coil3.compose.AsyncImage
import coil3.network.NetworkHeaders
import coil3.network.httpHeaders
import coil3.request.ImageRequest
import dev.rokbot.app.CoilImageAuthPolicy
import dev.rokbot.app.RokBotApp
import dev.rokbot.app.data.local.MediaDiskCache
import dev.rokbot.app.data.remote.AttachmentChunkDataSource
import dev.rokbot.app.ui.components.LocalBackSwipeLock
import dev.rokbot.app.ui.components.SheetSpring
import dev.rokbot.app.ui.components.holdBackSwipeWhileDragging
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotMotion
import dev.rokbot.nativeapp.ImageViewerMath
import dev.rokbot.nativeapp.ZoomImageView
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Deferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream
import kotlin.math.abs
import kotlin.math.roundToInt
import kotlin.math.sign

data class MediaLightboxItem(
    val source: String,
    val name: String = "image.png",
    val caption: String? = null,
    val mimeType: String = "image/png",
    val headers: Map<String, String> = emptyMap(),
    val isVideo: Boolean = false,
    val durationMs: Long? = null,
    val attachmentKey: String? = null,
    val rawPath: String? = null,
    val lazyResolver: (suspend () -> Pair<String, Map<String, String>>?)? = null,
    val fallbackResolver: (suspend () -> Pair<String, Map<String, String>>?)? = null
)

internal fun isDirectlyLoadableMediaSource(source: String): Boolean {
    val s = source.trim()
    if (s.isEmpty()) return false
    if (s.startsWith("http://", ignoreCase = true) ||
        s.startsWith("https://", ignoreCase = true) ||
        s.startsWith("data:", ignoreCase = true) ||
        s.startsWith("rokbot-chunk://", ignoreCase = true) ||
        s.startsWith("content://", ignoreCase = true)
    ) {
        return true
    }
    if (s.startsWith("file:", ignoreCase = true)) {
        val decoded = stripFileSchemePath(s)
        if (decoded.isBlank()) return false
        return runCatching {
            val f = File(decoded)
            f.exists() && f.isFile && f.canRead() && f.length() > 0L
        }.getOrDefault(false)
    }
    if (s.startsWith("/")) {
        return runCatching {
            val f = File(s)
            f.exists() && f.isFile && f.canRead() && f.length() > 0L
        }.getOrDefault(false)
    }
    return false
}

internal fun mergeGalleryItemsIntoConversation(
    conversationGallery: List<MediaLightboxItem>,
    galleryItems: List<MediaLightboxItem>,
    localIdx: Int
): Pair<List<MediaLightboxItem>, Int> {
    if (galleryItems.isEmpty()) {
        return conversationGallery to 0
    }
    val clampedLocal = localIdx.coerceIn(0, galleryItems.lastIndex)
    if (conversationGallery.size <= 1) {
        return galleryItems to clampedLocal
    }

    val merged = conversationGallery.toMutableList()
    val usedConvIndices = mutableSetOf<Int>()
    val matchedIndices = IntArray(galleryItems.size) { -1 }

    galleryItems.forEachIndexed { gIdx, gItem ->
        val gKey = gItem.attachmentKey?.takeIf { it.isNotBlank() }
        val gRawPath = gItem.rawPath?.takeIf { it.isNotBlank() }
        val gSrc = gItem.source.takeIf { it.isNotBlank() }
        val gSrcLoadable = gSrc != null && isDirectlyLoadableMediaSource(gSrc)
        val gName = gItem.name.takeIf { it.isNotBlank() }

        var convIdx = -1
        if (gKey != null) {
            convIdx = (merged.indices).firstOrNull { i ->
                i !in usedConvIndices && merged[i].attachmentKey == gKey
            } ?: -1
        }
        if (convIdx < 0 && gRawPath != null) {
            convIdx = (merged.indices).firstOrNull { i ->
                i !in usedConvIndices && merged[i].rawPath == gRawPath
            } ?: -1
        }
        if (convIdx < 0 && gSrcLoadable) {
            convIdx = (merged.indices).firstOrNull { i ->
                i !in usedConvIndices && merged[i].source == gSrc
            } ?: -1
        }
        if (convIdx < 0 && gName != null && gKey == null && gRawPath == null) {
            val candidates = merged.indices.filter { i ->
                i !in usedConvIndices && merged[i].name == gName
            }
            if (candidates.size == 1) {
                convIdx = candidates.first()
            }
        }
        if (convIdx < 0 && gName != null) {
            val candidates = merged.indices.filter { i ->
                i !in usedConvIndices && merged[i].name == gName
            }
            if (candidates.size == 1) {
                convIdx = candidates.first()
            }
        }

        if (convIdx >= 0) {
            usedConvIndices.add(convIdx)
            matchedIndices[gIdx] = convIdx
            val existing = merged[convIdx]
            val existingLoadable = isDirectlyLoadableMediaSource(existing.source)
            val shouldUpdateSource = gSrcLoadable || (!existingLoadable && gSrc != null)
            merged[convIdx] = existing.copy(
                source = if (shouldUpdateSource) gSrc.orEmpty() else existing.source,
                headers = when {
                    gSrcLoadable -> gItem.headers
                    gItem.headers.isNotEmpty() -> gItem.headers
                    else -> existing.headers
                },
                attachmentKey = existing.attachmentKey ?: gItem.attachmentKey,
                rawPath = existing.rawPath ?: gItem.rawPath,
                lazyResolver = existing.lazyResolver ?: gItem.lazyResolver,
                fallbackResolver = existing.fallbackResolver ?: gItem.fallbackResolver
            )
        }
    }

    val targetConvIdx = matchedIndices.getOrNull(clampedLocal) ?: -1
    return if (targetConvIdx >= 0) {
        merged to targetConvIdx
    } else {
        galleryItems to clampedLocal
    }
}

internal fun deduplicateBatchFileNames(
    names: List<String>,
    fallbackPrefix: String = "rokbot_image"
): List<String> {
    val usedCounts = mutableMapOf<String, Int>()
    return names.mapIndexed { idx, rawName ->
        val cleaned = rawName.trim().ifBlank { "${fallbackPrefix}_${idx + 1}.png" }
        val dot = cleaned.lastIndexOf('.')
        val hasExt = dot > 0 && dot < cleaned.lastIndex
        val stem = if (hasExt) cleaned.substring(0, dot) else cleaned
        val ext = if (hasExt) cleaned.substring(dot) else ""
        val key = cleaned.lowercase()
        val seen = usedCounts[key] ?: 0
        if (seen == 0) {
            usedCounts[key] = 1
            cleaned
        } else {
            var nextNum = seen + 1
            var candidate = "${stem}_${nextNum}${ext}"
            while (usedCounts.containsKey(candidate.lowercase())) {
                nextNum += 1
                candidate = "${stem}_${nextNum}${ext}"
            }
            usedCounts[key] = nextNum
            usedCounts[candidate.lowercase()] = 1
            candidate
        }
    }
}

internal suspend fun resolveExportSourceWithFallback(
    item: MediaLightboxItem,
    resolvedOverride: Pair<String, Map<String, String>>? = null,
    reader: suspend (String, Map<String, String>) -> ByteArray?
): Pair<Pair<String, Map<String, String>>, ByteArray>? {
    val primaryCandidate: Pair<String, Map<String, String>>? = when {
        resolvedOverride != null && isDirectlyLoadableMediaSource(resolvedOverride.first) -> resolvedOverride
        isDirectlyLoadableMediaSource(item.source) -> item.source to item.headers
        else -> null
    }
    var usedLazy = false
    val candidate1 = primaryCandidate ?: run {
        usedLazy = true
        item.lazyResolver?.invoke()?.takeIf { isDirectlyLoadableMediaSource(it.first) }
    }
    if (candidate1 != null) {
        val bytes = try {
            reader(candidate1.first, candidate1.second)
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Throwable) {
            null
        }
        if (bytes != null && bytes.isNotEmpty()) {
            return candidate1 to bytes
        }
    }
    val fallbackFn = item.fallbackResolver ?: if (!usedLazy) item.lazyResolver else null
    if (fallbackFn != null) {
        val candidate2 = try {
            fallbackFn.invoke()?.takeIf { isDirectlyLoadableMediaSource(it.first) }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Throwable) {
            null
        }
        if (candidate2 != null && candidate2.first != candidate1?.first) {
            val bytes = try {
                reader(candidate2.first, candidate2.second)
            } catch (ce: CancellationException) {
                throw ce
            } catch (_: Throwable) {
                null
            }
            if (bytes != null && bytes.isNotEmpty()) {
                return candidate2 to bytes
            }
        }
    }
    return null
}

data class LightboxActionBridge(
    val onSendMessageAboutImage: ((item: MediaLightboxItem, text: String) -> Unit)? = null,
    val onStartVoiceCall: (() -> Unit)? = null,
    val onForwardImage: ((item: MediaLightboxItem) -> Unit)? = null
)

val LocalLightboxActionBridge = compositionLocalOf<LightboxActionBridge?> { null }

private val lightboxHttpClient: OkHttpClient
    get() = RokBotApp.instance.okHttpClient

internal fun buildLightboxOriginScopedClient(
    context: Context,
    baseClient: OkHttpClient = lightboxHttpClient,
    extraOrigins: List<String?> = listOf(runCatching { RokBotApp.instance.apiService.currentGatewayUrl() }.getOrNull())
): OkHttpClient {
    val allowedOrigins = CoilImageAuthPolicy.pairedAllowedOrigins(context, *extraOrigins.toTypedArray())
    return CoilImageAuthPolicy.buildOriginScopedClient(
        baseClient = baseClient,
        allowedOrigins = allowedOrigins,
        isKnownTailcatLoopback = { targetUrl ->
            CoilImageAuthPolicy.isKnownTailcatLoopback(context, targetUrl)
        },
        blockHttpsDowngradeRedirect = true
    )
}

private fun isValidImageFile(file: File): Boolean {
    if (!file.exists() || !file.isFile || file.length() <= 0L) return false
    return runCatching {
        val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(file.absolutePath, opts)
        opts.outWidth > 0 && opts.outHeight > 0
    }.getOrDefault(false)
}

private fun stableFullImageCacheKeyForItem(item: MediaLightboxItem): String? {
    val raw = item.rawPath?.takeIf { it.isNotBlank() }
    return if (raw != null) {
        val hostKey = runCatching { RokBotApp.instance.apiService.currentHostStorageKey() }.getOrDefault("default")
        MediaDiskCache.stableMediaCacheKey(hostKey, "", raw, "full")
    } else {
        item.attachmentKey?.takeIf { it.isNotBlank() }
    }
}

internal suspend fun resolveHttpImageToCache(
    context: Context,
    url: String,
    headers: Map<String, String>,
    isVideo: Boolean = false,
    stableCacheKey: String? = null,
    baseClient: OkHttpClient? = null
): File? = withContext(Dispatchers.IO) {
    runCatching {
        if (!isVideo && !stableCacheKey.isNullOrBlank()) {
            MediaDiskCache.peekImageFile(context, stableCacheKey)?.let { persisted ->
                if (isValidImageFile(persisted)) {
                    return@runCatching persisted
                }
                persisted.delete()
            }
        }
        val key = ImageViewerMath.sourceKey(url)
        val outFile = File(context.cacheDir, "viewer_http_$key.img")
        if (outFile.exists() && outFile.length() > 0L) {
            if (isVideo || isValidImageFile(outFile)) {
                val now = System.currentTimeMillis()
                if (now - outFile.lastModified() > 60_000L) {
                    runCatching { outFile.setLastModified(now) }
                }
                return@runCatching outFile
            }
            outFile.delete()
        }
        val reqBuilder = Request.Builder().url(url).get()
        headers.forEach { (k, v) -> reqBuilder.header(k, v) }
        val scopedClient = buildLightboxOriginScopedClient(
            context = context,
            baseClient = baseClient ?: lightboxHttpClient
        )
        scopedClient.newCall(reqBuilder.build()).execute().use { resp ->
            if (!resp.isSuccessful) return@runCatching null
            val contentType = resp.header("Content-Type")?.lowercase().orEmpty()
            if (!isVideo) {
                if (contentType.startsWith("text/html") ||
                    contentType.startsWith("application/json") ||
                    contentType.startsWith("text/plain")
                ) {
                    return@runCatching null
                }
            }
            val body = resp.body ?: return@runCatching null
            val tmp = File(context.cacheDir, "viewer_http_${key}_.tmp")
            body.byteStream().use { input ->
                FileOutputStream(tmp).use { output -> input.copyTo(output) }
            }
            if (tmp.length() <= 0L || (!isVideo && !isValidImageFile(tmp))) {
                tmp.delete()
                return@runCatching null
            }
            if (!isVideo && !stableCacheKey.isNullOrBlank()) {
                val persisted = MediaDiskCache.putImageBytes(
                    context = context,
                    cacheKey = stableCacheKey,
                    bytes = tmp.readBytes(),
                    mimeHint = contentType.ifBlank { "image/png" }
                )
                if (persisted != null && persisted.exists() && persisted.length() > 0L) {
                    tmp.delete()
                    return@runCatching persisted
                }
            }
            if (!tmp.renameTo(outFile)) {
                tmp.copyTo(outFile, overwrite = true)
                tmp.delete()
            }
            runCatching { outFile.setLastModified(System.currentTimeMillis()) }
            prunePreviewAndViewerCache(context.cacheDir)
            outFile
        }
    }.getOrNull()
}

private suspend fun readMediaBytesFromLoadableSource(
    context: Context,
    src: String,
    headers: Map<String, String>,
    isVideo: Boolean,
    stableCacheKey: String? = null
): ByteArray? = withContext(Dispatchers.IO) {
    runCatching {
        if (src.startsWith("${AttachmentChunkDataSource.SCHEME}://", ignoreCase = true)) {
            val uri = Uri.parse(src)
            val agentId = uri.getQueryParameter("agentId").orEmpty()
            val path = uri.getQueryParameter("path").orEmpty()
            if (agentId.isNotBlank() && path.isNotBlank()) {
                val safeKey = ImageViewerMath.sourceKey(src)
                val tmp = File(context.cacheDir, "viewer_chunk_$safeKey.bin")
                try {
                    val mime = RokBotApp.instance.apiService.downloadAttachmentChunksToFile(agentId, path, tmp)
                    if (mime != null && tmp.exists() && tmp.length() > 0L) {
                        return@runCatching tmp.readBytes().takeIf { it.isNotEmpty() }
                    }
                } finally {
                    runCatching { tmp.delete() }
                }
            }
            return@runCatching null
        }
        if (src.startsWith("data:", true)) {
            val comma = src.indexOf(',')
            if (comma >= 0 && src.substring(0, comma).contains("base64", ignoreCase = true)) {
                val payloadStart = ImageViewerMath.base64PayloadStart(src)
                if (payloadStart >= 0) {
                    val out = java.io.ByteArrayOutputStream()
                    ImageViewerMath.decodeBase64(src, payloadStart, out)
                    return@runCatching out.toByteArray().takeIf { it.isNotEmpty() }
                }
                return@runCatching Base64.decode(src.substring(comma + 1), Base64.DEFAULT)
                    .takeIf { it.isNotEmpty() }
            }
            return@runCatching null
        }
        if (src.startsWith("content://", true)) {
            val uri = Uri.parse(src)
            context.contentResolver.openInputStream(uri)?.use { input ->
                return@runCatching input.readBytes().takeIf { it.isNotEmpty() }
            }
        }
        if (src.startsWith("file://", true)) {
            val decodedPath = stripFileSchemePath(src)
            val localFile = File(decodedPath)
            if (localFile.exists() && localFile.isFile && localFile.canRead() && localFile.length() > 0L) {
                return@runCatching localFile.readBytes().takeIf { it.isNotEmpty() }
            }
            val uri = Uri.parse(src)
            context.contentResolver.openInputStream(uri)?.use { input ->
                return@runCatching input.readBytes().takeIf { it.isNotEmpty() }
            }
        }
        val localFile = File(src)
        if (localFile.exists() && localFile.isFile && localFile.canRead() && localFile.length() > 0L) {
            return@runCatching localFile.readBytes().takeIf { it.isNotEmpty() }
        }
        val cached = if (isVideo) {
            if (src.startsWith("http://", true) || src.startsWith("https://", true)) {
                resolveHttpImageToCache(context, src, headers, isVideo = true)
            } else null
        } else {
            prepareViewerImageSource(context, src)?.let { File(it.path) }
                ?: if (src.startsWith("http://", true) || src.startsWith("https://", true)) {
                    resolveHttpImageToCache(context, src, headers, isVideo = false, stableCacheKey = stableCacheKey)
                } else {
                    null
                }
        }
        if (cached != null && cached.exists()) {
            return@runCatching cached.readBytes().takeIf { it.isNotEmpty() }
        }
        null
    }.getOrNull()
}

private suspend fun readItemBytesForExport(
    context: Context,
    item: MediaLightboxItem,
    resolvedOverride: Pair<String, Map<String, String>>? = null,
    onResolvedUpdate: ((Pair<String, Map<String, String>>) -> Unit)? = null
): Pair<ByteArray, String>? = withContext(Dispatchers.IO) {
    val mime = inferMimeFromFile(item.name, item.mimeType)
    val stableKey = if (!item.isVideo) stableFullImageCacheKeyForItem(item) else null
    val result = resolveExportSourceWithFallback(
        item = item,
        resolvedOverride = resolvedOverride,
        reader = { src, headers ->
            readMediaBytesFromLoadableSource(context, src, headers, item.isVideo, stableCacheKey = stableKey)
        }
    ) ?: return@withContext null
    onResolvedUpdate?.invoke(result.first)
    result.second to mime
}

private fun inferMimeFromFile(name: String, fallback: String): String {
    val lower = name.lowercase()
    return when {
        lower.endsWith(".mp4") || lower.endsWith(".m4v") -> "video/mp4"
        lower.endsWith(".mov") -> "video/quicktime"
        lower.endsWith(".webm") -> "video/webm"
        lower.endsWith(".jpg") || lower.endsWith(".jpeg") -> "image/jpeg"
        lower.endsWith(".webp") -> "image/webp"
        lower.endsWith(".gif") -> "image/gif"
        lower.endsWith(".png") -> "image/png"
        fallback.isNotBlank() -> fallback
        else -> "image/png"
    }
}

private suspend fun resolveItemUriFromLoadableSource(
    context: Context,
    src: String,
    headers: Map<String, String>,
    stableCacheKey: String? = null
): Uri? = withContext(Dispatchers.IO) {
    runCatching {
        if (src.startsWith("content://", true)) {
            return@runCatching Uri.parse(src)
        }
        if (src.startsWith("file://", true)) {
            val decoded = stripFileSchemePath(src)
            val localFile = File(decoded)
            if (localFile.exists() && localFile.isFile && localFile.canRead() && localFile.length() > 0L) {
                return@runCatching Uri.fromFile(localFile)
            }
        }
        val local = prepareViewerImageSource(context, src)?.let { File(it.path) }
            ?: if (src.startsWith("http://", true) || src.startsWith("https://", true)) {
                resolveHttpImageToCache(context, src, headers, isVideo = false, stableCacheKey = stableCacheKey)
            } else {
                File(src).takeIf { it.exists() && it.isFile && it.canRead() && it.length() > 0L }
            }
        local?.let { Uri.fromFile(it) }
    }.getOrNull()
}

private suspend fun resolveItemUriForMarkup(
    context: Context,
    item: MediaLightboxItem,
    resolvedOverride: Pair<String, Map<String, String>>? = null,
    onResolvedUpdate: ((Pair<String, Map<String, String>>) -> Unit)? = null
): Uri? = withContext(Dispatchers.IO) {
    val stableKey = stableFullImageCacheKeyForItem(item)
    val primary = when {
        resolvedOverride != null && isDirectlyLoadableMediaSource(resolvedOverride.first) -> resolvedOverride
        isDirectlyLoadableMediaSource(item.source) -> item.source to item.headers
        else -> null
    }
    var usedLazy = false
    val candidate1 = primary ?: run {
        usedLazy = true
        item.lazyResolver?.invoke()?.takeIf { isDirectlyLoadableMediaSource(it.first) }
    }
    if (candidate1 != null) {
        val uri = resolveItemUriFromLoadableSource(context, candidate1.first, candidate1.second, stableCacheKey = stableKey)
        if (uri != null) {
            onResolvedUpdate?.invoke(candidate1)
            return@withContext uri
        }
    }
    val fallbackFn = item.fallbackResolver ?: if (!usedLazy) item.lazyResolver else null
    if (fallbackFn != null) {
        val candidate2 = try {
            fallbackFn.invoke()?.takeIf { isDirectlyLoadableMediaSource(it.first) }
        } catch (ce: CancellationException) {
            throw ce
        } catch (_: Throwable) {
            null
        }
        if (candidate2 != null && candidate2.first != candidate1?.first) {
            val uri = resolveItemUriFromLoadableSource(context, candidate2.first, candidate2.second, stableCacheKey = stableKey)
            if (uri != null) {
                onResolvedUpdate?.invoke(candidate2)
                return@withContext uri
            }
        }
    }
    null
}

internal fun cleanLightboxCaption(rawCaption: String?, fileName: String): String? {
    val c = rawCaption?.trim()?.takeIf { it.isNotBlank() } ?: return null
    val base = fileName.substringBeforeLast('.').trim()
    if (c == fileName.trim() || c == base) return null
    if (Regex("^(?:image|img|photo|screenshot|pasted)[_-]?[0-9a-f-]*$", RegexOption.IGNORE_CASE).matches(c)) return null
    if (Regex("^\\d{10,16}(?:-[0-9a-f]+)*$", RegexOption.IGNORE_CASE).matches(c)) return null
    return c
}

@Composable
fun MediaLightboxDialog(
    images: List<MediaLightboxItem>,
    initialIndex: Int = 0,
    onSendMessageAboutImage: ((MediaLightboxItem, String) -> Unit)? = null,
    onStartVoiceCall: (() -> Unit)? = null,
    onForwardImage: ((MediaLightboxItem) -> Unit)? = null,
    onDismiss: () -> Unit
) {
    if (images.isEmpty()) return
    val context = LocalContext.current
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val backSwipeLock = LocalBackSwipeLock.current
    DisposableEffect(backSwipeLock) {
        if (backSwipeLock != null) backSwipeLock.overlayLockCount += 1
        onDispose {
            if (backSwipeLock != null) backSwipeLock.overlayLockCount = (backSwipeLock.overlayLockCount - 1).coerceAtLeast(0)
        }
    }
    val keyboardController = LocalSoftwareKeyboardController.current
    val bridge = LocalLightboxActionBridge.current
    val effectiveSend = onSendMessageAboutImage ?: bridge?.onSendMessageAboutImage
    val effectiveVoice = onStartVoiceCall ?: bridge?.onStartVoiceCall
    val effectiveForward = onForwardImage ?: bridge?.onForwardImage
    val currentOnDismiss by rememberUpdatedState(onDismiss)
    val clampedInitial = initialIndex.coerceIn(0, images.lastIndex)
    val pagerState = rememberPagerState(initialPage = clampedInitial, pageCount = { images.size })
    val rackListState = rememberLazyListState()
    var rackViewportWidthPx by remember { mutableIntStateOf(0) }
    var chromeVisible by remember { mutableStateOf(true) }
    var isCurrentZoomed by remember { mutableStateOf(false) }
    val enterProgress = remember { Animatable(0f) }
    LaunchedEffect(Unit) {
        enterProgress.animateTo(1f, tween(220, easing = FastOutSlowInEasing))
    }
    val dismissDragY = remember { Animatable(0f) }
    var isDismissing by remember { mutableStateOf(false) }
    var busyAction by remember { mutableStateOf(false) }
    var showMoreMenu by remember { mutableStateOf(false) }
    var selectMode by remember { mutableStateOf(false) }
    var selectedPages by remember(images) { mutableStateOf<Set<Int>>(emptySet()) }
    var batchProgressText by remember { mutableStateOf<String?>(null) }
    var markupTargetUri by remember { mutableStateOf<Uri?>(null) }
    var markupTargetPage by remember { mutableIntStateOf(0) }
    var messageDraft by remember { mutableStateOf("") }
    val editedImageUris = remember(images) { mutableStateMapOf<Int, String>() }
    val resolvedSources = remember(images) {
        mutableStateMapOf<Int, Pair<String, Map<String, String>>>().apply {
            images.forEachIndexed { idx, item ->
                if (isDirectlyLoadableMediaSource(item.source)) {
                    put(idx, item.source to item.headers)
                }
            }
        }
    }
    val resolvingPages = remember(images) { mutableStateMapOf<Int, Boolean>() }
    val failedPages = remember(images) { mutableStateMapOf<Int, Boolean>() }
    val inflightLock = remember(images) { Mutex() }
    val inflightResolvers = remember(images) { mutableMapOf<Int, Deferred<Pair<String, Map<String, String>>?>>() }
    val fallbackAttemptedPages = remember(images) { mutableStateMapOf<Int, Boolean>() }
    val messageFocusRequester = remember { FocusRequester() }
    val viewConfig = LocalViewConfiguration.current

    fun effectiveItem(index: Int): MediaLightboxItem {
        val raw = images[index]
        val edited = editedImageUris[index]
        if (!edited.isNullOrBlank()) {
            return raw.copy(source = edited, headers = emptyMap(), lazyResolver = null, fallbackResolver = null)
        }
        val resolved = resolvedSources[index]
        if (resolved != null && isDirectlyLoadableMediaSource(resolved.first)) {
            return raw.copy(source = resolved.first, headers = resolved.second)
        }
        return if (isDirectlyLoadableMediaSource(raw.source)) {
            raw
        } else {
            raw.copy(source = "", headers = emptyMap())
        }
    }

    suspend fun ensureResolved(
        index: Int,
        forceFallback: Boolean = false
    ): Pair<String, Map<String, String>>? {
        if (index !in images.indices) return null
        val edited = editedImageUris[index]
        if (!edited.isNullOrBlank()) return edited to emptyMap()
        val raw = images[index]
        if (!forceFallback) {
            resolvedSources[index]?.takeIf { isDirectlyLoadableMediaSource(it.first) }?.let { return it }
            if (isDirectlyLoadableMediaSource(raw.source)) {
                val pair = raw.source to raw.headers
                resolvedSources[index] = pair
                failedPages[index] = false
                return pair
            }
        }
        val resolver = if (forceFallback) {
            raw.fallbackResolver ?: raw.lazyResolver
        } else {
            raw.lazyResolver ?: raw.fallbackResolver
        } ?: run {
            if (!isDirectlyLoadableMediaSource(raw.source)) {
                failedPages[index] = true
            }
            return null
        }

        val deferred = inflightLock.withLock {
            if (forceFallback) {
                inflightResolvers.remove(index)?.cancel()
                resolvedSources.remove(index)
                failedPages[index] = false
            } else {
                inflightResolvers[index]?.takeIf { it.isActive }?.let { return@withLock it }
            }
            resolvingPages[index] = true
            failedPages[index] = false
            val created = scope.async(Dispatchers.IO) {
                try {
                    resolver.invoke()?.takeIf { isDirectlyLoadableMediaSource(it.first) }
                } catch (ce: CancellationException) {
                    throw ce
                } catch (_: Throwable) {
                    null
                }
            }
            inflightResolvers[index] = created
            created
        }

        val result = try {
            deferred.await()
        } catch (ce: CancellationException) {
            throw ce
        } finally {
            withContext(NonCancellable) {
                inflightLock.withLock {
                    if (inflightResolvers[index] === deferred) {
                        inflightResolvers.remove(index)
                        resolvingPages[index] = false
                    }
                }
            }
        }
        if (result != null) {
            resolvedSources[index] = result
            failedPages[index] = false
        } else if (!resolvedSources.containsKey(index)) {
            failedPages[index] = true
        }
        return result
    }

    val activePage = pagerState.currentPage.coerceIn(0, images.lastIndex)
    val activeItem = effectiveItem(activePage)
    val cleanCaption = remember(activeItem) {
        cleanLightboxCaption(activeItem.caption, activeItem.name)
    }

    // Prioritized background preloader: active page -> immediate neighbors -> remaining thumbnails
    LaunchedEffect(images, activePage) {
        if (images.isEmpty()) return@LaunchedEffect
        val orderedIndices = buildList {
            add(activePage)
            for (delta in 1..images.size) {
                val prev = activePage - delta
                val next = activePage + delta
                if (prev in images.indices) add(prev)
                if (next in images.indices) add(next)
            }
        }.distinct()
        val sem = Semaphore(3)
        coroutineScope {
            orderedIndices.map { idx ->
                async {
                    val alreadyResolved = editedImageUris.containsKey(idx) ||
                        resolvedSources[idx]?.let { isDirectlyLoadableMediaSource(it.first) } == true
                    if (!alreadyResolved) {
                        sem.withPermit {
                            ensureResolved(idx, forceFallback = false)
                        }
                    }
                }
            }.awaitAll()
        }
    }

    val saveAllProgressTemplate = tr("已保存 %d/%d 张到相册", "Saved %d/%d to Photos")
    val saveMultipleItems: (List<Int>) -> Unit = { targetIndices ->
        val validIndices = targetIndices.filter { it in images.indices }.distinct()
        if (validIndices.isNotEmpty() && !busyAction) {
            scope.launch {
                busyAction = true
                var savedCount = 0
                val dedupedNames = deduplicateBatchFileNames(
                    validIndices.map { idx ->
                        images[idx].name.ifBlank { "rokbot_${System.currentTimeMillis()}_${idx + 1}.png" }
                    }
                )
                validIndices.forEachIndexed { pos, idx ->
                    batchProgressText = "${pos + 1}/${validIndices.size}"
                    val currentOverride = ensureResolved(idx, forceFallback = false) ?: resolvedSources[idx]
                    val resolvedItem = effectiveItem(idx)
                    val exported = readItemBytesForExport(
                        context = context,
                        item = resolvedItem,
                        resolvedOverride = currentOverride,
                        onResolvedUpdate = { resolvedPair ->
                            resolvedSources[idx] = resolvedPair
                            failedPages[idx] = false
                        }
                    )
                    if (exported != null) {
                        val safeName = dedupedNames[pos]
                        val ok = saveMediaBytesToDevice(
                            context = context,
                            bytes = exported.first,
                            fileName = safeName,
                            mimeType = exported.second
                        )
                        if (ok) savedCount += 1
                    }
                }
                batchProgressText = null
                busyAction = false
                Toast.makeText(
                    context,
                    String.format(saveAllProgressTemplate, savedCount, validIndices.size),
                    Toast.LENGTH_SHORT
                ).show()
                if (selectMode) {
                    selectMode = false
                    selectedPages = emptySet()
                }
            }
        }
    }

    LaunchedEffect(activePage, rackViewportWidthPx, images.size) {
        if (images.size > 1 && rackViewportWidthPx > 0) {
            val slotPx = with(density) { 52.dp.roundToPx() }
            val centerOffset = -((rackViewportWidthPx - slotPx) / 2).coerceAtLeast(0)
            rackListState.animateScrollToItem(activePage, scrollOffset = centerOffset)
        }
    }

    // Upstream ImageViewerHero drag-to-dismiss curves
    val dragBandPx = with(density) { 420.dp.toPx() }.coerceAtLeast(1f)
    val dismissDistThresholdPx = with(density) { 55.dp.toPx() }
    val dismissVelThresholdPx = with(density) { 480.dp.toPx() }
    val shrinkReachPx = with(density) { 210.dp.toPx() }.coerceAtLeast(1f)
    val backdropFadePx = with(density) { 55.dp.toPx() }.coerceAtLeast(1f)
    val chromeFadePx = with(density) { 110.dp.toPx() }.coerceAtLeast(1f)
    val dragTravelAbs = abs(dismissDragY.value)
    val shrinkFrac = (dragTravelAbs / shrinkReachPx).coerceIn(0f, 1f)
    val imageScale = (1f - 0.14f * shrinkFrac) * (0.94f + 0.06f * enterProgress.value)
    val imageCornerRadius = if (dragTravelAbs > 2f) (18.dp * shrinkFrac) else 0.dp
    val backdropAlpha = (1f - (dragTravelAbs / backdropFadePx).coerceIn(0f, 1f) * 0.88f) * enterProgress.value
    val dragChromeAlpha = (1f - (dragTravelAbs / chromeFadePx).coerceIn(0f, 1f)) * enterProgress.value

    suspend fun shareActiveImage() {
        val shareChooserTitle = context.getString(android.R.string.ok).let {
            if (java.util.Locale.getDefault().language.startsWith("zh")) "分享图片" else "Share image"
        }
        val shareFailedMsg = if (java.util.Locale.getDefault().language.startsWith("zh")) "无法分享此图片" else "Unable to share image"
        busyAction = true
        val exported = readItemBytesForExport(
            context = context,
            item = activeItem,
            resolvedOverride = resolvedSources[activePage],
            onResolvedUpdate = { resolvedSources[activePage] = it }
        )
        if (exported != null) {
            val shareFile = withContext(Dispatchers.IO) {
                val dir = File(context.cacheDir, "shared_images").apply { mkdirs() }
                val safe = activeItem.name.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "image.png" }
                File(dir, safe).apply { writeBytes(exported.first) }
            }
            val uri: Uri = FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                shareFile
            )
            val shareIntent = Intent(Intent.ACTION_SEND).apply {
                type = exported.second
                putExtra(Intent.EXTRA_STREAM, uri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            context.startActivity(Intent.createChooser(shareIntent, shareChooserTitle))
        } else {
            Toast.makeText(context, shareFailedMsg, Toast.LENGTH_SHORT).show()
        }
        busyAction = false
    }

    fun submitMessageAboutImage() {
        val trimmed = messageDraft.trim()
        if (trimmed.isEmpty()) return
        val itemToSend = activeItem
        messageDraft = ""
        keyboardController?.hide()
        effectiveSend?.invoke(itemToSend, trimmed)
        currentOnDismiss()
    }

    Dialog(
        onDismissRequest = { currentOnDismiss() },
        properties = DialogProperties(
            usePlatformDefaultWidth = false,
            decorFitsSystemWindows = false
        )
    ) {
        val dialogView = LocalView.current
        SideEffect {
            runCatching {
                (dialogView.parent as? DialogWindowProvider)?.window?.let { w ->
                    w.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                    w.setDimAmount(0f)
                    WindowCompat.setDecorFitsSystemWindows(w, false)
                    val ctrl = WindowInsetsControllerCompat(w, dialogView)
                    ctrl.isAppearanceLightStatusBars = false
                    ctrl.isAppearanceLightNavigationBars = false
                }
            }
        }

        BackHandler { currentOnDismiss() }

        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = backdropAlpha.coerceIn(0f, 1f)))
        ) {
            HorizontalPager(
                state = pagerState,
                userScrollEnabled = !isCurrentZoomed && abs(dismissDragY.value) < 6f && !isDismissing,
                modifier = Modifier
                    .fillMaxSize()
                    .holdBackSwipeWhileDragging()
                    .graphicsLayer {
                        translationY = dismissDragY.value
                        scaleX = imageScale
                        scaleY = imageScale
                        alpha = enterProgress.value
                    }
                    .then(
                        if (imageCornerRadius > 0.dp) Modifier.clip(RoundedCornerShape(imageCornerRadius))
                        else Modifier
                    )
                    .pointerInput(isCurrentZoomed, isDismissing) {
                        if (!isCurrentZoomed && !isDismissing) {
                            val touchSlop = viewConfig.touchSlop
                            val velocityTracker = VelocityTracker()
                            awaitEachGesture {
                                val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                                var totalDx = 0f
                                var totalDy = 0f
                                var rawY = 0f
                                var dragging = false
                                var cancelled = false
                                velocityTracker.resetTracking()
                                velocityTracker.addPosition(down.uptimeMillis, down.position)
                                while (true) {
                                    val event = awaitPointerEvent(PointerEventPass.Initial)
                                    val pressedCount = event.changes.count { it.pressed }
                                    if (pressedCount > 1) {
                                        cancelled = true
                                        break
                                    }
                                    val change = event.changes.firstOrNull { it.id == down.id }
                                    if (change == null || !change.pressed) break
                                    val dx = change.position.x - change.previousPosition.x
                                    val dy = change.position.y - change.previousPosition.y
                                    if (!dragging) {
                                        totalDx += dx
                                        totalDy += dy
                                        if (abs(totalDx) > touchSlop && abs(totalDx) >= abs(totalDy)) {
                                            cancelled = true
                                            break
                                        }
                                        if (abs(totalDy) > touchSlop && abs(totalDy) > abs(totalDx) * 1.3f) {
                                            dragging = true
                                            rawY = totalDy
                                            change.consume()
                                            velocityTracker.addPosition(change.uptimeMillis, change.position)
                                            val travel = 0.5f * rawY * dragBandPx / (dragBandPx + abs(rawY))
                                            scope.launch { dismissDragY.snapTo(travel) }
                                        }
                                    } else {
                                        change.consume()
                                        rawY += dy
                                        velocityTracker.addPosition(change.uptimeMillis, change.position)
                                        val travel = 0.5f * rawY * dragBandPx / (dragBandPx + abs(rawY))
                                        scope.launch { dismissDragY.snapTo(travel) }
                                    }
                                }
                                if (dragging && !cancelled) {
                                    val vy = velocityTracker.calculateVelocity().y
                                    val slope = dragBandPx / (dragBandPx + abs(rawY))
                                    val travelVel = 0.5f * slope * slope * vy
                                    val curY = dismissDragY.value
                                    if (abs(curY) > dismissDistThresholdPx || abs(travelVel) > dismissVelThresholdPx) {
                                        isDismissing = true
                                        haptics.lightTap()
                                        val dir = when {
                                            abs(curY) > 10f -> sign(curY)
                                            travelVel != 0f -> sign(travelVel)
                                            else -> 1f
                                        }
                                        val targetY = dir * with(density) { 640.dp.toPx() }
                                        scope.launch {
                                            dismissDragY.animateTo(
                                                targetValue = targetY,
                                                animationSpec = tween(180, easing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)),
                                                initialVelocity = travelVel
                                            )
                                            currentOnDismiss()
                                        }
                                    } else {
                                        scope.launch {
                                            dismissDragY.animateTo(0f, RokBotMotion.SheetSpring, initialVelocity = travelVel)
                                        }
                                    }
                                } else if (dismissDragY.value != 0f) {
                                    scope.launch {
                                        dismissDragY.animateTo(0f, RokBotMotion.SheetSpring)
                                    }
                                }
                            }
                        }
                    }
            ) { page ->
                val item = effectiveItem(page)
                val isResolvingPage = resolvingPages[page] == true
                val hasFailedPage = failedPages[page] == true
                if (item.isVideo) {
                    LightboxVideoPageContent(
                        item = item,
                        hasMultiStrip = images.size > 1,
                        chromeVisible = chromeVisible,
                        dragChromeAlpha = dragChromeAlpha,
                        onToggleChrome = { chromeVisible = !chromeVisible },
                        onZoomChanged = { zoomed ->
                            if (page == pagerState.currentPage) isCurrentZoomed = zoomed
                        },
                        onRequestResolve = { forceFallback -> ensureResolved(page, forceFallback) }
                    )
                } else {
                    LightboxPageContent(
                        item = item,
                        pageKey = item.attachmentKey ?: "$page:${item.name}",
                        isResolving = isResolvingPage,
                        hasFailed = hasFailedPage,
                        onRequestResolve = { forceFallback -> ensureResolved(page, forceFallback) },
                        onToggleChrome = { chromeVisible = !chromeVisible },
                        onZoomChanged = { zoomed ->
                            if (page == pagerState.currentPage) isCurrentZoomed = zoomed
                        },
                        onPageStep = { direction ->
                            val target = (page + direction).coerceIn(0, images.lastIndex)
                            if (target != page) {
                                scope.launch { pagerState.animateScrollToPage(target) }
                            }
                        }
                    )
                }
            }

            // Top Chrome Bar matching upstream SandImageViewer / SandBarItems: [X] on left, [Pencil, ...] grouped on right
            AnimatedVisibility(
                visible = chromeVisible,
                enter = fadeIn(),
                exit = fadeOut(),
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .graphicsLayer { alpha = dragChromeAlpha }
            ) {
                val pillFill = Color(0xFF1C1C1E).copy(alpha = 0.72f)
                val pillBorder = BorderStroke(0.5.dp, Color.White.copy(alpha = 0.14f))
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .statusBarsPadding()
                        .padding(horizontal = 16.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween
                ) {
                    Surface(
                        onClick = { currentOnDismiss() },
                        shape = CircleShape,
                        color = pillFill,
                        border = pillBorder,
                        modifier = Modifier.size(40.dp)
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(
                                Icons.Rounded.Close,
                                contentDescription = tr("关闭", "Close"),
                                tint = Color.White,
                                modifier = Modifier.size(19.dp)
                            )
                        }
                    }

                    val savedToastMsg = tr("已保存到相册", "Saved to Photos")
                    val saveFailedToastMsg = tr("保存失败", "Save failed")
                    val markupUnavailableMsg = tr("图片尚未就绪", "Image not ready")
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        if (images.size > 1) {
                            Surface(
                                onClick = {
                                    if (selectMode) {
                                        selectMode = false
                                        selectedPages = emptySet()
                                    } else {
                                        selectMode = true
                                        selectedPages = setOf(activePage)
                                    }
                                },
                                enabled = !busyAction,
                                shape = CircleShape,
                                color = if (selectMode) Color.White else pillFill,
                                border = pillBorder,
                                modifier = Modifier.height(40.dp)
                            ) {
                                Box(
                                    contentAlignment = Alignment.Center,
                                    modifier = Modifier.padding(horizontal = 14.dp)
                                ) {
                                    Text(
                                        text = if (selectMode) tr("完成", "Done") else tr("多选", "Select"),
                                        color = if (selectMode) Color.Black else Color.White,
                                        fontSize = 13.sp,
                                        fontWeight = FontWeight.Medium
                                    )
                                }
                            }
                        }
                        if (!activeItem.isVideo && !selectMode) {
                            Surface(
                                onClick = {
                                    scope.launch {
                                        busyAction = true
                                        val uri = resolveItemUriForMarkup(
                                            context = context,
                                            item = activeItem,
                                            resolvedOverride = resolvedSources[activePage],
                                            onResolvedUpdate = { resolvedSources[activePage] = it }
                                        )
                                        busyAction = false
                                        if (uri != null) {
                                            markupTargetPage = activePage
                                            markupTargetUri = uri
                                        } else {
                                            Toast.makeText(context, markupUnavailableMsg, Toast.LENGTH_SHORT).show()
                                        }
                                    }
                                },
                                enabled = !busyAction,
                                shape = CircleShape,
                                color = pillFill,
                                border = pillBorder,
                                modifier = Modifier.size(40.dp)
                            ) {
                                Box(contentAlignment = Alignment.Center) {
                                    Icon(
                                        Icons.Rounded.Edit,
                                        contentDescription = tr("标注", "Edit"),
                                        tint = Color.White,
                                        modifier = Modifier.size(18.dp)
                                    )
                                }
                            }
                        }

                        Box {
                            Surface(
                                onClick = { showMoreMenu = true },
                                enabled = !busyAction,
                                shape = CircleShape,
                                color = pillFill,
                                border = pillBorder,
                                modifier = Modifier.size(40.dp)
                            ) {
                                Box(contentAlignment = Alignment.Center) {
                                    Icon(
                                        Icons.Rounded.MoreHoriz,
                                        contentDescription = tr("更多", "More"),
                                        tint = Color.White,
                                        modifier = Modifier.size(20.dp)
                                    )
                                }
                            }

                            DropdownMenu(
                                expanded = showMoreMenu,
                                onDismissRequest = { showMoreMenu = false },
                                shape = RoundedCornerShape(16.dp),
                                containerColor = Color(0xFF1F1F22),
                                border = BorderStroke(0.5.dp, Color.White.copy(alpha = 0.12f))
                            ) {
                                DropdownMenuItem(
                                    text = {
                                        Text(
                                            tr("转发", "Forward"),
                                            color = Color.White,
                                            fontSize = 15.sp,
                                            fontWeight = FontWeight.Normal
                                        )
                                    },
                                    leadingIcon = {
                                        Icon(
                                            Icons.AutoMirrored.Rounded.Forward,
                                            contentDescription = null,
                                            tint = Color.White.copy(alpha = 0.78f),
                                            modifier = Modifier.size(19.dp)
                                        )
                                    },
                                    onClick = {
                                        showMoreMenu = false
                                        if (effectiveForward != null) {
                                            effectiveForward.invoke(activeItem)
                                        } else {
                                            scope.launch { shareActiveImage() }
                                        }
                                    }
                                )
                                if (!activeItem.isVideo) {
                                    val copiedImageMsg = tr("已复制图片", "Copied image")
                                    val copyFailedMsg = tr("复制失败", "Copy failed")
                                    DropdownMenuItem(
                                        text = {
                                            Text(
                                                tr("复制", "Copy"),
                                                color = Color.White,
                                                fontSize = 15.sp,
                                                fontWeight = FontWeight.Normal
                                            )
                                        },
                                        leadingIcon = {
                                            Icon(
                                                Icons.Rounded.ContentCopy,
                                                contentDescription = null,
                                                tint = Color.White.copy(alpha = 0.78f),
                                                modifier = Modifier.size(19.dp)
                                            )
                                        },
                                        onClick = {
                                            showMoreMenu = false
                                            scope.launch {
                                                busyAction = true
                                                val exported = readItemBytesForExport(
            context = context,
            item = activeItem,
            resolvedOverride = resolvedSources[activePage],
            onResolvedUpdate = { resolvedSources[activePage] = it }
        )
                                                val ok = exported != null && copyImageBytesToClipboard(
                                                    context = context,
                                                    bytes = exported.first,
                                                    fileName = activeItem.name.ifBlank { "rokbot_${System.currentTimeMillis()}.png" }
                                                )
                                                busyAction = false
                                                Toast.makeText(
                                                    context,
                                                    if (ok) copiedImageMsg else copyFailedMsg,
                                                    Toast.LENGTH_SHORT
                                                ).show()
                                            }
                                        }
                                    )
                                }
                                DropdownMenuItem(
                                    text = {
                                        Text(
                                            tr("分享", "Share"),
                                            color = Color.White,
                                            fontSize = 15.sp,
                                            fontWeight = FontWeight.Normal
                                        )
                                    },
                                    leadingIcon = {
                                        Icon(
                                            Icons.Rounded.Share,
                                            contentDescription = null,
                                            tint = Color.White.copy(alpha = 0.78f),
                                            modifier = Modifier.size(19.dp)
                                        )
                                    },
                                    onClick = {
                                        showMoreMenu = false
                                        scope.launch { shareActiveImage() }
                                    }
                                )
                                DropdownMenuItem(
                                    text = {
                                        Text(
                                            tr("保存", "Save"),
                                            color = Color.White,
                                            fontSize = 15.sp,
                                            fontWeight = FontWeight.Normal
                                        )
                                    },
                                    leadingIcon = {
                                        Icon(
                                            Icons.Rounded.Download,
                                            contentDescription = null,
                                            tint = Color.White.copy(alpha = 0.78f),
                                            modifier = Modifier.size(19.dp)
                                        )
                                    },
                                    onClick = {
                                        showMoreMenu = false
                                        scope.launch {
                                            busyAction = true
                                            val exported = readItemBytesForExport(
            context = context,
            item = activeItem,
            resolvedOverride = resolvedSources[activePage],
            onResolvedUpdate = { resolvedSources[activePage] = it }
        )
                                            val ok = exported != null && saveMediaBytesToDevice(
                                                context = context,
                                                bytes = exported.first,
                                                fileName = activeItem.name.ifBlank { "rokbot_${System.currentTimeMillis()}.png" },
                                                mimeType = exported.second
                                            )
                                            busyAction = false
                                            Toast.makeText(
                                                context,
                                                if (ok) savedToastMsg else saveFailedToastMsg,
                                                Toast.LENGTH_SHORT
                                            ).show()
                                        }
                                    }
                                )
                                if (images.size > 1) {
                                    DropdownMenuItem(
                                        text = {
                                            Text(
                                                tr("保存全部 (${images.size})", "Save all (${images.size})"),
                                                color = Color.White,
                                                fontSize = 15.sp,
                                                fontWeight = FontWeight.Normal
                                            )
                                        },
                                        leadingIcon = {
                                            Icon(
                                                Icons.Rounded.Download,
                                                contentDescription = null,
                                                tint = Color.White.copy(alpha = 0.78f),
                                                modifier = Modifier.size(19.dp)
                                            )
                                        },
                                        onClick = {
                                            showMoreMenu = false
                                            saveMultipleItems(images.indices.toList())
                                        }
                                    )
                                    DropdownMenuItem(
                                        text = {
                                            Text(
                                                tr("多选保存", "Select to save"),
                                                color = Color.White,
                                                fontSize = 15.sp,
                                                fontWeight = FontWeight.Normal
                                            )
                                        },
                                        leadingIcon = {
                                            Icon(
                                                Icons.Rounded.Check,
                                                contentDescription = null,
                                                tint = Color.White.copy(alpha = 0.78f),
                                                modifier = Modifier.size(19.dp)
                                            )
                                        },
                                        onClick = {
                                            showMoreMenu = false
                                            selectMode = true
                                            selectedPages = setOf(activePage)
                                        }
                                    )
                                }
                            }
                        }
                    }
                }
            }

            // Bottom scrim + optional caption + centered ImageViewerRack + floating dark composer pill
            AnimatedVisibility(
                visible = chromeVisible,
                enter = fadeIn(),
                exit = fadeOut(),
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .graphicsLayer { alpha = dragChromeAlpha }
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(
                            Brush.verticalGradient(
                                colors = listOf(
                                    Color.Transparent,
                                    Color.Black.copy(alpha = 0.50f),
                                    Color.Black.copy(alpha = 0.65f)
                                )
                            )
                        )
                        .navigationBarsPadding()
                        .imePadding()
                        .padding(horizontal = 14.dp, vertical = 10.dp),
                    horizontalAlignment = Alignment.CenterHorizontally
                ) {
                    if (cleanCaption != null) {
                        Text(
                            text = cleanCaption,
                            color = Color.White.copy(alpha = 0.72f),
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Normal,
                            textAlign = TextAlign.Center,
                            maxLines = 3,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.padding(start = 24.dp, end = 24.dp, bottom = 10.dp)
                        )
                    }
                    if (batchProgressText != null && !selectMode) {
                        Surface(
                            shape = RoundedCornerShape(999.dp),
                            color = Color(0xFF1C1C1E).copy(alpha = 0.90f),
                            border = BorderStroke(0.5.dp, Color.White.copy(alpha = 0.16f)),
                            modifier = Modifier.padding(bottom = 10.dp)
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                modifier = Modifier.padding(horizontal = 14.dp, vertical = 7.dp)
                            ) {
                                CircularProgressIndicator(
                                    color = Color.White,
                                    strokeWidth = 2.dp,
                                    modifier = Modifier.size(14.dp)
                                )
                                Text(
                                    text = tr("正在保存 $batchProgressText…", "Saving $batchProgressText…"),
                                    color = Color.White,
                                    fontSize = 12.5.sp,
                                    fontWeight = FontWeight.Medium
                                )
                            }
                        }
                    }
                    if (selectMode && images.size > 1) {
                        val allSelected = selectedPages.size >= images.size
                        Surface(
                            shape = RoundedCornerShape(999.dp),
                            color = Color(0xFF1C1C1E).copy(alpha = 0.90f),
                            border = BorderStroke(0.5.dp, Color.White.copy(alpha = 0.16f)),
                            modifier = Modifier.padding(bottom = 10.dp)
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
                            ) {
                                TextButton(
                                    onClick = {
                                        selectedPages = if (allSelected) emptySet() else images.indices.toSet()
                                    },
                                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                                    modifier = Modifier.height(30.dp)
                                ) {
                                    Text(
                                        text = if (allSelected) tr("取消全选", "Clear") else tr("全选", "Select all"),
                                        color = Color.White,
                                        fontSize = 12.5.sp
                                    )
                                }
                                Text(
                                    text = tr("已选 ${selectedPages.size}/${images.size}", "${selectedPages.size}/${images.size}"),
                                    color = Color.White.copy(alpha = 0.80f),
                                    fontSize = 12.5.sp
                                )
                                Button(
                                    onClick = { saveMultipleItems(selectedPages.sorted()) },
                                    enabled = !busyAction && selectedPages.isNotEmpty(),
                                    shape = CircleShape,
                                    colors = ButtonDefaults.buttonColors(
                                        containerColor = Color.White,
                                        contentColor = Color.Black,
                                        disabledContainerColor = Color.White.copy(alpha = 0.25f),
                                        disabledContentColor = Color.White.copy(alpha = 0.6f)
                                    ),
                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 0.dp),
                                    modifier = Modifier.height(30.dp)
                                ) {
                                    Text(
                                        text = batchProgressText ?: tr("保存 (${selectedPages.size})", "Save (${selectedPages.size})"),
                                        fontSize = 12.5.sp,
                                        fontWeight = FontWeight.SemiBold
                                    )
                                }
                            }
                        }
                    }
                    if (images.size > 1) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .onSizeChanged { rackViewportWidthPx = it.width }
                                .padding(bottom = 12.dp)
                        ) {
                            LazyRow(
                                state = rackListState,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                                contentPadding = PaddingValues(horizontal = 8.dp),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .holdBackSwipeWhileDragging()
                            ) {
                                itemsIndexed(
                                    items = images,
                                    key = { idx, item -> item.attachmentKey ?: "$idx:${item.name}" },
                                    contentType = { _, item -> if (item.isVideo) "video_thumb" else "image_thumb" }
                                ) { idx, thumbRaw ->
                                    val thumb = effectiveItem(idx)
                                    val hasLoadableSrc = isDirectlyLoadableMediaSource(thumb.source)
                                    val isThumbResolving = resolvingPages[idx] == true
                                    LaunchedEffect(idx, hasLoadableSrc) {
                                        if (!hasLoadableSrc && failedPages[idx] != true) {
                                            ensureResolved(idx, forceFallback = false)
                                        }
                                    }
                                    val selected = idx == pagerState.currentPage
                                    val isBatchChecked = selectMode && idx in selectedPages
                                    val model = remember(thumb.source, thumb.headers) {
                                        if (!hasLoadableSrc) {
                                            null
                                        } else {
                                            val builder = ImageRequest.Builder(context)
                                                .data(thumb.source)
                                                .size(160, 160)
                                            if (thumb.headers.isNotEmpty() && thumb.source.startsWith("http", true)) {
                                                val nh = NetworkHeaders.Builder().apply {
                                                    thumb.headers.forEach { (k, v) -> set(k, v) }
                                                }.build()
                                                builder.httpHeaders(nh)
                                            }
                                            builder.build()
                                        }
                                    }
                                    Box(
                                        modifier = Modifier
                                            .size(52.dp)
                                            .clip(RoundedCornerShape(10.dp))
                                            .then(
                                                when {
                                                    isBatchChecked -> Modifier.border(
                                                        width = 2.dp,
                                                        color = Color(0xFF0A84FF),
                                                        shape = RoundedCornerShape(10.dp)
                                                    )
                                                    selected -> Modifier.border(
                                                        width = 2.dp,
                                                        color = Color.White.copy(alpha = 0.95f),
                                                        shape = RoundedCornerShape(10.dp)
                                                    )
                                                    else -> Modifier
                                                }
                                            )
                                            .clickable {
                                                if (selectMode) {
                                                    selectedPages = if (idx in selectedPages) {
                                                        selectedPages - idx
                                                    } else {
                                                        selectedPages + idx
                                                    }
                                                }
                                                scope.launch { pagerState.animateScrollToPage(idx) }
                                            },
                                        contentAlignment = Alignment.Center
                                    ) {
                                        if (model != null) {
                                            AsyncImage(
                                                model = model,
                                                contentDescription = thumb.name,
                                                contentScale = ContentScale.Crop,
                                                onError = {
                                                    if (thumb.source.startsWith("http", true) &&
                                                        fallbackAttemptedPages[idx] != true
                                                    ) {
                                                        fallbackAttemptedPages[idx] = true
                                                        scope.launch {
                                                            ensureResolved(idx, forceFallback = true)
                                                        }
                                                    }
                                                },
                                                modifier = Modifier
                                                    .size(48.dp)
                                                    .clip(RoundedCornerShape(8.dp))
                                                    .background(Color.White.copy(alpha = 0.08f))
                                                    .alpha(if (selected || isBatchChecked) 1f else 0.55f)
                                            )
                                        } else {
                                            Box(
                                                contentAlignment = Alignment.Center,
                                                modifier = Modifier
                                                    .size(48.dp)
                                                    .clip(RoundedCornerShape(8.dp))
                                                    .background(Color.White.copy(alpha = 0.10f))
                                            ) {
                                                if (isThumbResolving) {
                                                    CircularProgressIndicator(
                                                        color = Color.White.copy(alpha = 0.72f),
                                                        strokeWidth = 1.5.dp,
                                                        modifier = Modifier.size(14.dp)
                                                    )
                                                }
                                            }
                                        }
                                        if (selectMode) {
                                            Box(
                                                contentAlignment = Alignment.Center,
                                                modifier = Modifier
                                                    .align(Alignment.TopEnd)
                                                    .padding(4.dp)
                                                    .size(16.dp)
                                                    .clip(CircleShape)
                                                    .background(
                                                        if (isBatchChecked) Color(0xFF0A84FF)
                                                        else Color.Black.copy(alpha = 0.5f)
                                                    )
                                                    .border(1.dp, Color.White.copy(alpha = 0.9f), CircleShape)
                                            ) {
                                                if (isBatchChecked) {
                                                    Icon(
                                                        Icons.Rounded.Check,
                                                        contentDescription = null,
                                                        tint = Color.White,
                                                        modifier = Modifier.size(11.dp)
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                            Box(
                                modifier = Modifier
                                    .align(Alignment.CenterStart)
                                    .width(24.dp)
                                    .height(52.dp)
                                    .background(
                                        Brush.horizontalGradient(
                                            listOf(Color.Black.copy(alpha = 0.65f), Color.Transparent)
                                        )
                                    )
                            )
                            Box(
                                modifier = Modifier
                                    .align(Alignment.CenterEnd)
                                    .width(24.dp)
                                    .height(52.dp)
                                    .background(
                                        Brush.horizontalGradient(
                                            listOf(Color.Transparent, Color.Black.copy(alpha = 0.65f))
                                        )
                                    )
                            )
                        }
                    }

                    // Bottom dark composer pill matching ImageViewerComposer
                    val composerPlaceholder = if (cleanCaption != null) {
                        tr("关于「$cleanCaption」发消息", "Message about \"$cleanCaption\"")
                    } else {
                        tr("关于图片发消息", "Message about image")
                    }
                    Surface(
                        shape = RoundedCornerShape(22.dp),
                        color = Color(0xFF1C1C1E).copy(alpha = 0.92f),
                        border = BorderStroke(0.5.dp, Color.White.copy(alpha = 0.14f)),
                        modifier = Modifier
                            .fillMaxWidth()
                            .defaultMinSize(minHeight = 44.dp)
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(start = 16.dp, end = 6.dp, top = 5.dp, bottom = 5.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .padding(end = 8.dp),
                                contentAlignment = Alignment.CenterStart
                            ) {
                                if (messageDraft.isEmpty()) {
                                    Text(
                                        text = composerPlaceholder,
                                        color = Color.White.copy(alpha = 0.45f),
                                        fontSize = 15.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                }
                                BasicTextField(
                                    value = messageDraft,
                                    onValueChange = { messageDraft = it },
                                    singleLine = true,
                                    textStyle = TextStyle(color = Color.White, fontSize = 15.sp),
                                    cursorBrush = SolidColor(Color.White),
                                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Send),
                                    keyboardActions = KeyboardActions(onSend = { submitMessageAboutImage() }),
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .focusRequester(messageFocusRequester)
                                )
                            }

                            val hasDraft = messageDraft.isNotBlank()
                            val showVoiceBtn = !hasDraft && effectiveVoice != null
                            Surface(
                                onClick = {
                                    if (hasDraft) {
                                        submitMessageAboutImage()
                                    } else if (effectiveVoice != null) {
                                        currentOnDismiss()
                                        effectiveVoice.invoke()
                                    }
                                },
                                enabled = hasDraft || effectiveVoice != null,
                                shape = CircleShape,
                                color = Color.White,
                                modifier = Modifier.size(34.dp)
                            ) {
                                Box(contentAlignment = Alignment.Center) {
                                    Icon(
                                        imageVector = if (showVoiceBtn) Icons.Rounded.Call else Icons.Rounded.ArrowUpward,
                                        contentDescription = if (showVoiceBtn) tr("语音通话", "Voice call") else tr("发送", "Send"),
                                        tint = if (hasDraft || showVoiceBtn) Color(0xFF141414) else Color(0xFF141414).copy(alpha = 0.35f),
                                        modifier = Modifier.size(18.dp)
                                    )
                                }
                            }
                        }
                    }
                }
            }

            val pendingMarkupUri = markupTargetUri
            if (pendingMarkupUri != null) {
                ImageMarkupSheet(
                    sourceUri = pendingMarkupUri,
                    onDismiss = { markupTargetUri = null },
                    onApply = { exportedUri ->
                        editedImageUris[markupTargetPage] = exportedUri.toString()
                        markupTargetUri = null
                    }
                )
            }
        }
    }
}

@Composable
private fun LightboxVideoPageContent(
    item: MediaLightboxItem,
    hasMultiStrip: Boolean,
    chromeVisible: Boolean,
    dragChromeAlpha: Float,
    onToggleChrome: () -> Unit,
    onZoomChanged: (Boolean) -> Unit = {},
    onRequestResolve: suspend (forceFallback: Boolean) -> Pair<String, Map<String, String>>? = { null }
) {
    val context = LocalContext.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()
    val scaleAnim = remember(item.source) { Animatable(1f) }
    val offsetXAnim = remember(item.source) { Animatable(0f) }
    val offsetYAnim = remember(item.source) { Animatable(0f) }
    val videoScale = scaleAnim.value
    val videoOffsetX = offsetXAnim.value
    val videoOffsetY = offsetYAnim.value
    LaunchedEffect(videoScale) {
        onZoomChanged(videoScale > 1.05f)
    }
    val backSwipeLock = LocalBackSwipeLock.current
    DisposableEffect(backSwipeLock) {
        if (backSwipeLock != null) backSwipeLock.overlayLockCount += 1
        onDispose {
            if (backSwipeLock != null) backSwipeLock.overlayLockCount = (backSwipeLock.overlayLockCount - 1).coerceAtLeast(0)
        }
    }
    var resolvedPair by remember(item.source) {
        mutableStateOf<Pair<String, Map<String, String>>?>(
            item.source.takeIf { isDirectlyLoadableMediaSource(it) }?.let { it to item.headers }
        )
    }
    var fallbackStage by remember(item.source) { mutableIntStateOf(0) }
    var pendingFallbackStage by remember(item.source) { mutableStateOf<Int?>(null) }
    LaunchedEffect(item, pendingFallbackStage) {
        val stage = pendingFallbackStage
        if (resolvedPair == null && stage == null) {
            val resolved = onRequestResolve(false) ?: item.lazyResolver?.invoke()
            if (resolved != null && isDirectlyLoadableMediaSource(resolved.first)) {
                resolvedPair = resolved
            }
        } else if (stage != null) {
            pendingFallbackStage = null
            val currentSrc = resolvedPair?.first
            val resolved = when (stage) {
                1 -> item.fallbackResolver?.invoke()
                    ?: onRequestResolve(true)
                    ?: item.lazyResolver?.invoke()
                else -> item.lazyResolver?.invoke()
                    ?: onRequestResolve(true)
            }
            if (resolved != null && isDirectlyLoadableMediaSource(resolved.first) && resolved.first != currentSrc) {
                resolvedPair = resolved
            }
        }
    }
    val spec = resolvedPair
    var isPlaying by remember { mutableStateOf(false) }
    var isMuted by remember { mutableStateOf(false) }
    var playbackSpeed by remember { mutableFloatStateOf(1f) }
    val progressState = remember(item.durationMs) {
        VideoPlaybackProgressState(initialDurationMs = (item.durationMs ?: 0L).coerceAtLeast(0L))
    }
    var videoAspect by remember { mutableFloatStateOf(16f / 9f) }

    val player = remember(spec, item.attachmentKey) {
        spec?.let { (src, hdrs) ->
            val apiSvc = runCatching { RokBotApp.instance.apiService }.getOrNull()
            createStreamingExoPlayer(
                context = context,
                uri = Uri.parse(src),
                headers = hdrs,
                customCacheKey = item.attachmentKey,
                apiService = apiSvc
            ).apply {
                playWhenReady = true
            }
        }
    }

    if (player != null) {
        DisposableEffect(player) {
            val listener = object : Player.Listener {
                override fun onIsPlayingChanged(playing: Boolean) {
                    isPlaying = playing
                }

                override fun onPlaybackStateChanged(playbackState: Int) {
                    if (player.duration > 0) progressState.durationMs = player.duration
                    if (playbackState == Player.STATE_ENDED) {
                        isPlaying = false
                        player.seekTo(0L)
                        player.pause()
                        progressState.positionMs = 0L
                    }
                }

                override fun onPlayerError(error: androidx.media3.common.PlaybackException) {
                    val hasStage1 = fallbackStage == 0 && (item.fallbackResolver != null || item.lazyResolver != null)
                    val hasStage2 = fallbackStage == 1 && item.lazyResolver != null
                    if (hasStage1) {
                        fallbackStage = 1
                        pendingFallbackStage = 1
                    } else if (hasStage2) {
                        fallbackStage = 2
                        pendingFallbackStage = 2
                    }
                }

                override fun onVideoSizeChanged(videoSize: androidx.media3.common.VideoSize) {
                    if (videoSize.width > 0 && videoSize.height > 0) {
                        videoAspect = videoSize.width.toFloat() / videoSize.height.toFloat()
                    }
                }
            }
            player.addListener(listener)
            onDispose {
                player.removeListener(listener)
                player.release()
            }
        }

        LaunchedEffect(player, isPlaying) {
            while (true) {
                if (player.duration > 0) progressState.durationMs = player.duration
                if (!progressState.isScrubbing) progressState.positionMs = player.currentPosition.coerceAtLeast(0L)
                if (!isPlaying) break
                kotlinx.coroutines.delay(80L)
            }
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .pointerInput(item.source) {
                detectTapGestures(
                    onTap = { onToggleChrome() },
                    onDoubleTap = { tapOffset ->
                        val animSpec = tween<Float>(durationMillis = 180, easing = FastOutSlowInEasing)
                        if (scaleAnim.value > 1.05f) {
                            scope.launch { scaleAnim.animateTo(1f, animSpec) }
                            scope.launch { offsetXAnim.animateTo(0f, animSpec) }
                            scope.launch { offsetYAnim.animateTo(0f, animSpec) }
                        } else {
                            val target = 2.5f
                            val cx = size.width / 2f
                            val cy = size.height / 2f
                            val tx = ((cx - tapOffset.x) * (target - 1f))
                                .coerceIn(-size.width * target * 0.5f, size.width * target * 0.5f)
                            val ty = ((cy - tapOffset.y) * (target - 1f))
                                .coerceIn(-size.height * target * 0.5f, size.height * target * 0.5f)
                            scope.launch { scaleAnim.animateTo(target, animSpec) }
                            scope.launch { offsetXAnim.animateTo(tx, animSpec) }
                            scope.launch { offsetYAnim.animateTo(ty, animSpec) }
                        }
                    }
                )
            }
            .pointerInput(item.source) {
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false)
                    do {
                        val event = awaitPointerEvent()
                        val zoomChange = event.calculateZoom()
                        val panChange = event.calculatePan()
                        val pointerCount = event.changes.count { it.pressed }
                        if (pointerCount >= 2 || scaleAnim.value > 1.05f || scaleAnim.value < 0.99f) {
                            val prevScale = scaleAnim.value
                            val nextScale = (prevScale * zoomChange).coerceIn(0.5f, 5f)
                            if (nextScale < 1f) {
                                scope.launch { scaleAnim.snapTo(nextScale) }
                                scope.launch { offsetXAnim.snapTo(0f) }
                                scope.launch { offsetYAnim.snapTo(0f) }
                            } else {
                                val centroid = event.calculateCentroid()
                                val ratio = nextScale / prevScale.coerceAtLeast(0.5f)
                                val cx = size.width / 2f
                                val cy = size.height / 2f
                                val nx = (offsetXAnim.value + (centroid.x - cx) * (1f - ratio) + panChange.x)
                                    .coerceIn(-size.width * nextScale * 0.5f, size.width * nextScale * 0.5f)
                                val ny = (offsetYAnim.value + (centroid.y - cy) * (1f - ratio) + panChange.y)
                                    .coerceIn(-size.height * nextScale * 0.5f, size.height * nextScale * 0.5f)
                                scope.launch { scaleAnim.snapTo(nextScale) }
                                scope.launch { offsetXAnim.snapTo(nx) }
                                scope.launch { offsetYAnim.snapTo(ny) }
                            }
                            event.changes.forEach { if (it.positionChanged()) it.consume() }
                        }
                    } while (event.changes.any { it.pressed })
                    if (scaleAnim.value < 1.02f) {
                        val bounceSpec = spring<Float>(dampingRatio = 0.78f, stiffness = 420f)
                        scope.launch { scaleAnim.animateTo(1f, bounceSpec) }
                        scope.launch { offsetXAnim.animateTo(0f, bounceSpec) }
                        scope.launch { offsetYAnim.animateTo(0f, bounceSpec) }
                    }
                }
            },
        contentAlignment = Alignment.Center
    ) {
        if (player == null) {
            CircularProgressIndicator(color = Color.White)
        } else {
            AndroidView(
                factory = { ctx ->
                    TextureView(ctx).also { tv ->
                        tv.tag = player
                        player.setVideoTextureView(tv)
                    }
                },
                update = { tv ->
                    if (tv.tag !== player) {
                        tv.tag = player
                        player.setVideoTextureView(tv)
                    }
                },
                onRelease = { tv ->
                    tv.tag = null
                },
                modifier = Modifier
                    .fillMaxWidth()
                    .aspectRatio(videoAspect.coerceIn(0.4f, 2.5f))
                    .graphicsLayer {
                        scaleX = videoScale
                        scaleY = videoScale
                        translationX = videoOffsetX
                        translationY = videoOffsetY
                    }
            )

            AnimatedVisibility(
                visible = chromeVisible,
                enter = fadeIn(),
                exit = fadeOut(),
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .navigationBarsPadding()
                    .imePadding()
                    .padding(bottom = if (hasMultiStrip) 196.dp else 138.dp)
                    .graphicsLayer { alpha = dragChromeAlpha }
            ) {
                LightboxVideoControlsBar(
                    player = player,
                    progressState = progressState,
                    isPlaying = isPlaying,
                    isMuted = isMuted,
                    playbackSpeed = playbackSpeed,
                    onTogglePlayPause = {
                        haptics.tick()
                        if (player.isPlaying) player.pause() else player.play()
                    },
                    onToggleMute = {
                        haptics.tick()
                        val nextMuted = !isMuted
                        isMuted = nextMuted
                        player.volume = if (nextMuted) 0f else 1f
                    },
                    onCycleSpeed = {
                        haptics.tick()
                        val speeds = listOf(1f, 1.5f, 2f)
                        val next = speeds[(speeds.indexOfFirst { abs(it - playbackSpeed) < 0.05f }.coerceAtLeast(0) + 1) % speeds.size]
                        playbackSpeed = next
                        player.setPlaybackSpeed(next)
                    }
                )
            }
        }
    }
}

@Stable
private class VideoPlaybackProgressState(initialDurationMs: Long) {
    var positionMs by mutableLongStateOf(0L)
    var durationMs by mutableLongStateOf(initialDurationMs)
    var isScrubbing by mutableStateOf(false)
    var scrubMs by mutableLongStateOf(0L)
}

@Composable
private fun LightboxVideoControlsBar(
    player: ExoPlayer,
    progressState: VideoPlaybackProgressState,
    isPlaying: Boolean,
    isMuted: Boolean,
    playbackSpeed: Float,
    onTogglePlayPause: () -> Unit,
    onToggleMute: () -> Unit,
    onCycleSpeed: () -> Unit
) {
    val durationMs = progressState.durationMs
    val displayPos = if (progressState.isScrubbing) progressState.scrubMs else progressState.positionMs
    val remaining = (durationMs - displayPos).coerceAtLeast(0L)
    val speedLabel = when {
        abs(playbackSpeed - 1.5f) < 0.05f -> "1.5×"
        abs(playbackSpeed - 2f) < 0.05f -> "2×"
        else -> "1×"
    }
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp)
            .clip(RoundedCornerShape(22.dp))
            .background(Color.Black.copy(alpha = 0.62f))
            .padding(horizontal = 10.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        IconButton(
            onClick = onTogglePlayPause,
            modifier = Modifier.size(32.dp)
        ) {
            Icon(
                imageVector = if (isPlaying) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
                contentDescription = if (isPlaying) "Pause" else "Play",
                tint = Color.White,
                modifier = Modifier.size(20.dp)
            )
        }
        Text(
            text = formatDurationSeconds(displayPos),
            color = Color.White.copy(alpha = 0.9f),
            fontSize = 11.5.sp,
            style = TextStyle(fontFeatureSettings = "tnum")
        )
        Slider(
            value = if (durationMs > 0L) (displayPos.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f) else 0f,
            onValueChange = { frac ->
                if (durationMs > 0L) {
                    progressState.isScrubbing = true
                    progressState.scrubMs = (frac * durationMs).toLong()
                }
            },
            onValueChangeFinished = {
                if (progressState.isScrubbing) {
                    val targetMs = progressState.scrubMs
                    player.seekTo(targetMs)
                    progressState.positionMs = targetMs
                    progressState.isScrubbing = false
                }
            },
            colors = SliderDefaults.colors(
                thumbColor = Color.White,
                activeTrackColor = Color.White,
                inactiveTrackColor = Color.White.copy(alpha = 0.28f)
            ),
            modifier = Modifier.weight(1f)
        )
        Text(
            text = "-${formatDurationSeconds(remaining)}",
            color = Color.White.copy(alpha = 0.78f),
            fontSize = 11.5.sp,
            style = TextStyle(fontFeatureSettings = "tnum")
        )
        IconButton(
            onClick = onToggleMute,
            modifier = Modifier.size(30.dp)
        ) {
            Icon(
                imageVector = if (isMuted) Icons.Rounded.VolumeOff else Icons.AutoMirrored.Rounded.VolumeUp,
                contentDescription = if (isMuted) "Unmute" else "Mute",
                tint = Color.White,
                modifier = Modifier.size(18.dp)
            )
        }
        Surface(
            onClick = onCycleSpeed,
            shape = RoundedCornerShape(12.dp),
            color = Color.White.copy(alpha = 0.18f)
        ) {
            Text(
                text = speedLabel,
                color = Color.White,
                fontSize = 11.5.sp,
                fontWeight = FontWeight.SemiBold,
                style = TextStyle(fontFeatureSettings = "tnum"),
                modifier = Modifier.padding(horizontal = 7.dp, vertical = 4.dp)
            )
        }
    }
}

@Composable
private fun LightboxPageContent(
    item: MediaLightboxItem,
    pageKey: String,
    isResolving: Boolean,
    hasFailed: Boolean,
    onRequestResolve: suspend (forceFallback: Boolean) -> Pair<String, Map<String, String>>?,
    onToggleChrome: () -> Unit,
    onZoomChanged: (Boolean) -> Unit,
    onPageStep: (Int) -> Unit
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val effectiveSrc = item.source
    val effectiveHeaders = item.headers
    val hasLoadableSrc = isDirectlyLoadableMediaSource(effectiveSrc)
    var prepared by remember(pageKey, effectiveSrc) { mutableStateOf<ZoomImageView.Source?>(null) }
    var prepareDone by remember(pageKey, effectiveSrc) { mutableStateOf(false) }
    var triedFallback by remember(pageKey) { mutableStateOf(false) }

    LaunchedEffect(pageKey, hasLoadableSrc, hasFailed) {
        if (!hasLoadableSrc && !hasFailed) {
            onRequestResolve(false)
        }
    }

    LaunchedEffect(pageKey, effectiveSrc, effectiveHeaders) {
        if (!hasLoadableSrc) {
            prepared = null
            prepareDone = false
            return@LaunchedEffect
        }
        prepared = null
        prepareDone = false
        val preparedResult = withContext(Dispatchers.IO) {
            val local = prepareViewerImageSource(context, effectiveSrc)
            if (local != null) {
                local
            } else if (effectiveSrc.startsWith("http://", true) || effectiveSrc.startsWith("https://", true)) {
                val stableKey = stableFullImageCacheKeyForItem(item)
                resolveHttpImageToCache(context, effectiveSrc, effectiveHeaders, isVideo = false, stableCacheKey = stableKey)?.let { cachedFile ->
                    prepareViewerImageSource(context, cachedFile.absolutePath)
                }
            } else {
                null
            }
        }
        if (preparedResult == null &&
            (effectiveSrc.startsWith("http://", true) || effectiveSrc.startsWith("https://", true)) &&
            !triedFallback
        ) {
            triedFallback = true
            val upgraded = onRequestResolve(true)
            if (upgraded != null && upgraded.first != effectiveSrc) {
                return@LaunchedEffect
            }
        }
        prepared = preparedResult
        prepareDone = true
    }

    val activeSource = prepared
    when {
        activeSource != null -> {
            AndroidView(
                factory = { ctx ->
                    ZoomImageView(ctx).apply {
                        setListener(object : ZoomImageView.Listener {
                            override fun onSingleTap() = onToggleChrome()
                            override fun onPage(direction: Int) = onPageStep(direction)
                            override fun onZoomChanged(isZoomed: Boolean) = onZoomChanged(isZoomed)
                        })
                        tag = activeSource.key
                        setSource(activeSource)
                    }
                },
                update = { view ->
                    if (view.tag != activeSource.key) {
                        view.tag = activeSource.key
                        view.setSource(activeSource)
                    }
                },
                onRelease = { view -> view.release() },
                modifier = Modifier.fillMaxSize()
            )
        }
        !hasLoadableSrc && hasFailed && !isResolving -> {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .clickable {
                        triedFallback = true
                        scope.launch { onRequestResolve(true) }
                    },
                contentAlignment = Alignment.Center
            ) {
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(8.dp)
                ) {
                    Text(
                        text = tr("图片无法加载", "Media unavailable"),
                        color = Color.White.copy(alpha = 0.78f),
                        fontSize = 14.sp
                    )
                    Surface(
                        shape = CircleShape,
                        color = Color.White.copy(alpha = 0.16f)
                    ) {
                        Text(
                            text = tr("点按重试", "Tap to retry"),
                            color = Color.White,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 8.dp)
                        )
                    }
                }
            }
        }
        !hasLoadableSrc || !prepareDone -> {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .pointerInput(pageKey) { detectTapGestures(onTap = { onToggleChrome() }) },
                contentAlignment = Alignment.Center
            ) {
                CircularProgressIndicator(color = Color.White)
            }
        }
        else -> {
            ComposePinchZoomImage(
                source = effectiveSrc,
                headers = effectiveHeaders,
                onTap = onToggleChrome,
                onZoomChanged = onZoomChanged
            )
        }
    }
}

@Composable
private fun ComposePinchZoomImage(
    source: String,
    headers: Map<String, String>,
    onTap: () -> Unit,
    onZoomChanged: (Boolean) -> Unit
) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val scaleAnim = remember(source) { Animatable(1f) }
    val offsetXAnim = remember(source) { Animatable(0f) }
    val offsetYAnim = remember(source) { Animatable(0f) }
    val scale = scaleAnim.value
    val offsetX = offsetXAnim.value
    val offsetY = offsetYAnim.value

    LaunchedEffect(scale) {
        onZoomChanged(scale > 1.05f)
    }

    val model = remember(source, headers) {
        if (headers.isNotEmpty() && source.startsWith("http", true)) {
            val nh = NetworkHeaders.Builder().apply {
                headers.forEach { (k, v) -> set(k, v) }
            }.build()
            ImageRequest.Builder(context).data(source).httpHeaders(nh).build()
        } else {
            source
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .pointerInput(source) {
                detectTapGestures(
                    onTap = { onTap() },
                    onDoubleTap = { tapOffset ->
                        val animSpec = tween<Float>(durationMillis = 180, easing = FastOutSlowInEasing)
                        if (scaleAnim.value > 1.05f) {
                            scope.launch { scaleAnim.animateTo(1f, animSpec) }
                            scope.launch { offsetXAnim.animateTo(0f, animSpec) }
                            scope.launch { offsetYAnim.animateTo(0f, animSpec) }
                        } else {
                            val target = 2.5f
                            val cx = size.width / 2f
                            val cy = size.height / 2f
                            val tx = ((cx - tapOffset.x) * (target - 1f))
                                .coerceIn(-size.width * target * 0.5f, size.width * target * 0.5f)
                            val ty = ((cy - tapOffset.y) * (target - 1f))
                                .coerceIn(-size.height * target * 0.5f, size.height * target * 0.5f)
                            scope.launch { scaleAnim.animateTo(target, animSpec) }
                            scope.launch { offsetXAnim.animateTo(tx, animSpec) }
                            scope.launch { offsetYAnim.animateTo(ty, animSpec) }
                        }
                    }
                )
            }
            .pointerInput(source) {
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false)
                    do {
                        val event = awaitPointerEvent()
                        val zoomChange = event.calculateZoom()
                        val panChange = event.calculatePan()
                        val pointerCount = event.changes.count { it.pressed }
                        if (pointerCount >= 2 || scaleAnim.value > 1.05f || scaleAnim.value < 0.99f) {
                            val prevScale = scaleAnim.value
                            val nextScale = (prevScale * zoomChange).coerceIn(0.5f, 5f)
                            if (nextScale < 1f) {
                                scope.launch { scaleAnim.snapTo(nextScale) }
                                scope.launch { offsetXAnim.snapTo(0f) }
                                scope.launch { offsetYAnim.snapTo(0f) }
                            } else {
                                val centroid = event.calculateCentroid()
                                val ratio = nextScale / prevScale.coerceAtLeast(0.5f)
                                val cx = size.width / 2f
                                val cy = size.height / 2f
                                val nx = (offsetXAnim.value + (centroid.x - cx) * (1f - ratio) + panChange.x)
                                    .coerceIn(-size.width * nextScale * 0.5f, size.width * nextScale * 0.5f)
                                val ny = (offsetYAnim.value + (centroid.y - cy) * (1f - ratio) + panChange.y)
                                    .coerceIn(-size.height * nextScale * 0.5f, size.height * nextScale * 0.5f)
                                scope.launch { scaleAnim.snapTo(nextScale) }
                                scope.launch { offsetXAnim.snapTo(nx) }
                                scope.launch { offsetYAnim.snapTo(ny) }
                            }
                            event.changes.forEach { if (it.positionChanged()) it.consume() }
                        }
                    } while (event.changes.any { it.pressed })
                    if (scaleAnim.value < 1.02f) {
                        val bounceSpec = spring<Float>(dampingRatio = 0.78f, stiffness = 420f)
                        scope.launch { scaleAnim.animateTo(1f, bounceSpec) }
                        scope.launch { offsetXAnim.animateTo(0f, bounceSpec) }
                        scope.launch { offsetYAnim.animateTo(0f, bounceSpec) }
                    }
                }
            },
        contentAlignment = Alignment.Center
    ) {
        AsyncImage(
            model = model,
            contentDescription = null,
            contentScale = ContentScale.Fit,
            modifier = Modifier
                .fillMaxSize()
                .graphicsLayer {
                    scaleX = scale
                    scaleY = scale
                    translationX = offsetX
                    translationY = offsetY
                }
        )
    }
}
