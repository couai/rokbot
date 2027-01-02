package dev.rokbot.app.ui.chat

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.ExifInterface
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.util.LruCache
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import dev.rokbot.app.ui.detail.CANVAS_SANDBOX_BASE_URL
import dev.rokbot.app.ui.detail.injectCanvasSandboxCsp
import dev.rokbot.app.ui.detail.isAllowedInlineCanvasResourceUrl
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.detectHorizontalDragGestures
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.automirrored.rounded.Reply
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.LayoutCoordinates
import androidx.compose.ui.layout.onPlaced
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import androidx.compose.ui.window.DialogWindowProvider
import androidx.compose.ui.zIndex
import androidx.core.content.FileProvider
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.cache.CacheDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.PlayerView
import coil3.compose.AsyncImage
import coil3.network.NetworkHeaders
import coil3.network.httpHeaders
import coil3.request.ImageRequest
import dev.rokbot.app.CoilImageAuthPolicy
import dev.rokbot.app.NativeActivityLauncher
import dev.rokbot.app.RokBotApp
import dev.rokbot.app.data.local.MediaDiskCache
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.remote.AttachmentChunkDataSource
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.StreamRequestSpec
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.components.AgentAvatar
import dev.rokbot.app.ui.components.AuthorTintScope
import dev.rokbot.app.ui.components.BotHues
import dev.rokbot.app.ui.components.LocalAuthorTint
import dev.rokbot.app.ui.components.LocalBotTint
import dev.rokbot.app.ui.components.RokBotHaptics
import dev.rokbot.app.ui.components.holdBackSwipeWhileDragging
import dev.rokbot.app.ui.components.ShimmerBox
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.SquircleSheetShape
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.components.rokBotSoftShadow
import dev.rokbot.app.ui.components.RokBotLivingAvatar
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.RokBotSandTokens
import dev.rokbot.app.ui.theme.SandChatType
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.BotAvatarStyle
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.nativeapp.HostApiClient
import dev.rokbot.nativeapp.ImageViewerMath
import dev.rokbot.nativeapp.ZoomImageView
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.BufferedOutputStream
import java.io.ByteArrayInputStream
import java.io.EOFException
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.InterruptedIOException
import java.io.OutputStream
import java.util.Collections
import kotlin.math.abs
import kotlin.math.hypot
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

data class LinkLiftResult(
    val displayContent: String,
    val urls: List<String>,
    val omitEmptyBubble: Boolean
)

private val linkLiftCache = object : LruCache<String, LinkLiftResult>(512) {}
private val canvasLinkRefsCache = object : LruCache<String, List<CanvasLinkRef>>(512) {}
private val imageAspectRatioCache = object : LruCache<String, Float>(512) {}
private val videoAspectRatioCache = object : LruCache<String, Float>(256) {}
private val canvasPreviewCache = object : LruCache<String, Pair<String?, String>>(32) {}

internal fun peekCachedImageAspectRatio(key: String): Float? =
    synchronized(imageAspectRatioCache) { imageAspectRatioCache.get(key) }

internal fun putCachedImageAspectRatio(key: String, ratio: Float) {
    if (!ratio.isFinite() || ratio <= 0f) return
    synchronized(imageAspectRatioCache) { imageAspectRatioCache.put(key, ratio) }
}

/**
 * Strips a trailing external URL from [raw] when link preview cards will render below,
 * and signals [omitEmptyBubble] when the message is a lone link.
 */
fun applyLinkLift(raw: String, isStreaming: Boolean): LinkLiftResult {
    if (isStreaming || raw.isBlank() || (!raw.contains("http://") && !raw.contains("https://"))) {
        return LinkLiftResult(displayContent = raw, urls = emptyList(), omitEmptyBubble = false)
    }
    val cacheKey = if (raw.length <= 8000) "${raw.length}:${raw.hashCode()}" else null
    if (cacheKey != null) {
        val hit = synchronized(linkLiftCache) { linkLiftCache.get(cacheKey) }
        if (hit != null && (hit.displayContent == raw || hit.urls.isNotEmpty())) {
            val expectedMatches = hit.displayContent.length <= raw.length && raw.startsWith(hit.displayContent)
            if (expectedMatches) return hit
        }
    }
    val urls = extractExternalUrls(raw, maxCount = 3)
    if (urls.isEmpty()) {
        val res = LinkLiftResult(displayContent = raw, urls = emptyList(), omitEmptyBubble = false)
        if (cacheKey != null) synchronized(linkLiftCache) { linkLiftCache.put(cacheKey, res) }
        return res
    }
    var trimmed = raw.trimEnd()
    val lastUrl = urls.last()
    val mdSelfLink = "[$lastUrl]($lastUrl)"
    val stripped = when {
        trimmed.endsWith(mdSelfLink) -> trimmed.removeSuffix(mdSelfLink).trimEnd()
        trimmed.endsWith("<$lastUrl>") -> trimmed.removeSuffix("<$lastUrl>").trimEnd()
        trimmed.endsWith(lastUrl) -> trimmed.removeSuffix(lastUrl).trimEnd()
        else -> trimmed
    }
    val res = LinkLiftResult(
        displayContent = stripped,
        urls = urls,
        omitEmptyBubble = stripped.isBlank()
    )
    if (cacheKey != null) synchronized(linkLiftCache) { linkLiftCache.put(cacheKey, res) }
    return res
}

/**
 * Computes continuous asymmetric bubble corners:
 * 20.dp outer corners, 8.dp tucked inner corners along the sender edge for multi-message runs.
 */
fun computeBubbleShape(
    isUser: Boolean,
    isSameRunAsPrev: Boolean,
    isSameRunAsNext: Boolean
): RoundedCornerShape {
    val outer = 20.dp
    val tucked = 8.dp
    return if (isUser) {
        RoundedCornerShape(
            topStart = outer,
            bottomStart = outer,
            topEnd = if (isSameRunAsPrev) tucked else outer,
            bottomEnd = if (isSameRunAsNext) tucked else outer
        )
    } else {
        RoundedCornerShape(
            topEnd = outer,
            bottomEnd = outer,
            topStart = if (isSameRunAsPrev) tucked else outer,
            bottomStart = if (isSameRunAsNext) tucked else outer
        )
    }
}

@Immutable
data class AgentCommPeer(
    val isFrom: Boolean,
    val peerId: String,
    val peerAgent: AgentSummary?,
    val peerName: String
)

data class CanvasLinkRef(
    val canvasId: String,
    val rawUrl: String
)

private val CANVAS_DEEP_LINK_REGEX = Regex(
    """(?:(?:rokbot|rokbot)://(?:app/v\d+/)?canvas/|canvas://)([A-Za-z0-9][A-Za-z0-9_-]{5,63})""",
    RegexOption.IGNORE_CASE
)
private val CANVAS_HTTP_LINK_REGEX = Regex(
    """(?:https?://[^\s<>()\[\]"']+)?/canvas/app/([A-Za-z0-9][A-Za-z0-9_-]{5,63})""",
    RegexOption.IGNORE_CASE
)

fun extractCanvasLinkRefs(raw: String, maxCount: Int = 2): List<CanvasLinkRef> {
    if (raw.isBlank() || (!raw.contains("canvas", ignoreCase = true))) return emptyList()
    val cacheKey = if (raw.length <= 8000) "$maxCount|${raw.length}:${raw.hashCode()}" else null
    if (cacheKey != null) {
        synchronized(canvasLinkRefsCache) { canvasLinkRefsCache.get(cacheKey) }?.let { return it }
    }
    val seen = LinkedHashSet<String>()
    val out = mutableListOf<CanvasLinkRef>()
    for (m in CANVAS_DEEP_LINK_REGEX.findAll(raw)) {
        val id = m.groupValues[1].lowercase()
        if (seen.add(id)) {
            out.add(CanvasLinkRef(id, m.value))
            if (out.size >= maxCount) {
                if (cacheKey != null) synchronized(canvasLinkRefsCache) { canvasLinkRefsCache.put(cacheKey, out) }
                return out
            }
        }
    }
    for (m in CANVAS_HTTP_LINK_REGEX.findAll(raw)) {
        val id = m.groupValues[1].lowercase()
        if (seen.add(id)) {
            out.add(CanvasLinkRef(id, m.value))
            if (out.size >= maxCount) {
                if (cacheKey != null) synchronized(canvasLinkRefsCache) { canvasLinkRefsCache.put(cacheKey, out) }
                return out
            }
        }
    }
    if (cacheKey != null) synchronized(canvasLinkRefsCache) { canvasLinkRefsCache.put(cacheKey, out) }
    return out
}

internal data class RegisteredMediaTarget(
    val key: String,
    val ref: AttachmentRef,
    val coords: LayoutCoordinates,
    val isMediaOnlyEntry: Boolean
)

internal data class RegisteredCaptionTarget(
    val key: String,
    val entryId: String,
    val text: String,
    val coords: LayoutCoordinates
)

internal val LocalMediaTargetRegistry = compositionLocalOf<MutableMap<String, RegisteredMediaTarget>?> { null }
internal val LocalCaptionTargetRegistry = compositionLocalOf<MutableMap<String, RegisteredCaptionTarget>?> { null }
internal val LocalLiftedMediaKey = compositionLocalOf<String?> { null }

internal class RowLongPressActiveState {
    @Volatile
    var active: Boolean = false
}

internal val LocalRowLongPressActiveState = compositionLocalOf<RowLongPressActiveState?> { null }

@Composable
private fun Modifier.mediaTapWithoutConsumingDown(
    enabled: Boolean,
    rowLongPressState: RowLongPressActiveState?,
    onPressedChange: ((Boolean) -> Unit)? = null,
    onTap: () -> Unit
): Modifier {
    val latestEnabled by rememberUpdatedState(enabled)
    val latestRowLongPressState by rememberUpdatedState(rowLongPressState)
    val latestOnPressedChange by rememberUpdatedState(onPressedChange)
    val latestOnTap by rememberUpdatedState(onTap)

    return this
        .semantics {
            role = Role.Button
            if (latestEnabled) {
                onClick {
                    latestOnTap()
                    true
                }
            }
        }
        .pointerInput(Unit) {
            val touchSlopPx = viewConfiguration.touchSlop
            awaitEachGesture {
                val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Main)
                if (!latestEnabled || down.isConsumed || latestRowLongPressState?.active == true) {
                    return@awaitEachGesture
                }
                val downPos = down.position
                var cancelled = false
                latestOnPressedChange?.invoke(true)
                try {
                    while (true) {
                        val event = awaitPointerEvent(PointerEventPass.Main)
                        if (event.changes.count { it.pressed } > 1 || latestRowLongPressState?.active == true) {
                            cancelled = true
                            break
                        }
                        val ch = event.changes.firstOrNull { it.id == down.id }
                        if (ch == null) {
                            cancelled = true
                            break
                        }
                        if (!ch.pressed) {
                            val dx = ch.position.x - downPos.x
                            val dy = ch.position.y - downPos.y
                            val inside = ch.position.x >= 0f &&
                                ch.position.x <= size.width.toFloat() &&
                                ch.position.y >= 0f &&
                                ch.position.y <= size.height.toFloat()
                            if (!cancelled &&
                                !ch.isConsumed &&
                                latestEnabled &&
                                latestRowLongPressState?.active != true &&
                                inside &&
                                hypot(dx, dy) <= touchSlopPx
                            ) {
                                ch.consume()
                                latestOnTap()
                            }
                            break
                        }
                        val dx = ch.position.x - downPos.x
                        val dy = ch.position.y - downPos.y
                        if (ch.isConsumed || hypot(dx, dy) > touchSlopPx) {
                            cancelled = true
                            break
                        }
                    }
                } finally {
                    latestOnPressedChange?.invoke(false)
                }
            }
        }
}

internal fun mediaTargetKeyFor(entryId: String?, ref: AttachmentRef, index: Int): String =
    "${ref.sourceEntryId ?: entryId.orEmpty()}|${ref.resolvedPath ?: ref.resolvedName}|$index"

internal fun captionTargetKeyFor(entryId: String?, suffix: String): String =
    "caption|${entryId.orEmpty()}|$suffix"

@Composable
internal fun LiftedCaptionPreview(
    text: String,
    isUser: Boolean
) {
    val colors = RokBotPalette
    Box(
        modifier = Modifier
            .widthIn(max = 260.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(colors.bgSurface2)
            .padding(horizontal = 11.dp, vertical = 7.dp)
    ) {
        Text(
            text = text,
            color = colors.textSecondary,
            fontSize = 13.sp,
            lineHeight = 18.sp,
            textAlign = if (isUser) TextAlign.End else TextAlign.Start
        )
    }
}

private val MediaCaptionShape = RoundedCornerShape(12.dp)
private val AttachmentImageShape = RoundedCornerShape(16.dp)

@Composable
private fun MediaCaptionBelowCard(
    text: String,
    sourceEntryId: String?,
    targetKey: String,
    isUser: Boolean,
    maxWidthDp: Dp = 260.dp
) {
    val colors = RokBotPalette
    val captionRegistry = LocalCaptionTargetRegistry.current
    val liftedKey = LocalLiftedMediaKey.current
    if (captionRegistry != null) {
        DisposableEffect(targetKey, captionRegistry) {
            onDispose { captionRegistry.remove(targetKey) }
        }
    }
    Box(
        modifier = Modifier
            .widthIn(max = maxWidthDp)
            .then(if (liftedKey == targetKey) Modifier.graphicsLayer { alpha = 0f } else Modifier)
            .onPlaced { coords ->
                if (captionRegistry != null && coords.isAttached && !sourceEntryId.isNullOrBlank()) {
                    captionRegistry[targetKey] = RegisteredCaptionTarget(
                        key = targetKey,
                        entryId = sourceEntryId,
                        text = text,
                        coords = coords
                    )
                }
            }
            .clip(MediaCaptionShape)
            .background(colors.bgSurface2)
            .padding(horizontal = 11.dp, vertical = 7.dp)
    ) {
        Text(
            text = text,
            color = colors.textSecondary,
            fontSize = 13.sp,
            lineHeight = 18.sp,
            textAlign = if (isUser) TextAlign.End else TextAlign.Start
        )
    }
}

@Composable
fun MessageBubbleView(
    item: NormalizedChatItem.MessageBubble,
    agentId: String,
    gatewayUrl: String?,
    repository: ChatRepository,
    showGroupAuthor: Boolean,
    onRetry: () -> Unit,
    onOpenImage: (String) -> Unit,
    onOpenImageGallery: ((List<MediaLightboxItem>, Int) -> Unit)? = null,
    currentUserId: String = "",
    onToggleReaction: ((String) -> Unit)? = null,
    bubbleModifier: Modifier = Modifier,
    allAgents: List<AgentSummary> = emptyList(),
    isGroupChat: Boolean = false,
    quotedPreview: String? = null,
    quotedAuthor: String? = null,
    quotedAttachment: AttachmentRef? = null,
    onClickQuote: (() -> Unit)? = null,
    onClickGroupMember: ((AgentSummary?, String) -> Unit)? = null,
    onClickBotChip: ((AgentSummary) -> Unit)? = null,
    onClickAgentAttribution: ((peerAgentId: String, peerAgent: AgentSummary?, peerName: String) -> Unit)? = null,
    onOpenVoiceMemoTranscript: ((AttachmentRef, String?) -> Unit)? = null,
    isSameRunAsPrev: Boolean = false,
    isSameRunAsNext: Boolean = false,
    showLinkPreviews: Boolean = true,
    attributionPeersOverride: List<AgentCommPeer>? = null,
    suppressAttribution: Boolean = false,
    isLiftPreview: Boolean = false,
    hideMediaInPreview: Boolean = false,
    isTextLifted: Boolean = false
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val botTint = LocalBotTint.current
    val findHighlights = LocalChatFindHighlights.current

    val speakerBot = remember(item.author?.id, item.senderName, allAgents, isGroupChat, item.isUser) {
        if (!isGroupChat || item.isUser) null
        else {
            val aid = item.author?.id?.takeIf { it.isNotBlank() }
            (if (aid != null) allAgents.find { it.id == aid } else null)
                ?: item.senderName?.takeIf { it.isNotBlank() }?.let { sn ->
                    allAgents.find { it.name.equals(sn, ignoreCase = true) }
                }
        }
    }
    val authorDisplayName = remember(item.author?.name, item.senderName, speakerBot) {
        speakerBot?.name?.takeIf { it.isNotBlank() }
            ?: item.senderName?.takeIf { it.isNotBlank() }
            ?: item.author?.name?.takeIf { it.isNotBlank() }
    }

    val sendingAlpha = if (item.localStatus == "queued") 0.65f else 1f
    val bubbleShape = remember(item.isUser, isSameRunAsPrev, isSameRunAsNext) {
        computeBubbleShape(item.isUser, isSameRunAsPrev, isSameRunAsNext)
    }

    // Inter-Bot attribution target (fromAgent takes precedence, else toAgent)
    val attributionInfo = remember(item.fromAgent, item.fromAgentName, item.toAgent, item.senderName, allAgents) {
        val fromRef = item.fromAgent
        val toRef = item.toAgent
        when {
            fromRef != null && fromRef.id.isNotBlank() -> {
                val peer = allAgents.find { it.id == fromRef.id }
                val name = peer?.name?.takeIf { it.isNotBlank() }
                    ?: item.fromAgentName?.takeIf { it.isNotBlank() }
                    ?: item.senderName?.takeIf { it.isNotBlank() }
                    ?: fromRef.id
                Triple(true, fromRef.id, peer to name)
            }
            toRef != null && toRef.id.isNotBlank() -> {
                val peer = allAgents.find { it.id == toRef.id }
                val name = peer?.name?.takeIf { it.isNotBlank() } ?: toRef.id
                Triple(false, toRef.id, peer to name)
            }
            else -> null
        }
    }

    AuthorTintScope(speakerAgent = speakerBot, enabled = isGroupChat && !item.isUser && speakerBot != null) {
        val authorTint = LocalAuthorTint.current
        val bubbleColor = when {
            item.isUser && botTint.enabled -> botTint.strong
            item.isUser -> colors.userBubble
            else -> colors.assistantBubble
        }
        val textColor = when {
            item.isUser && botTint.enabled -> botTint.onSolid
            item.isUser -> colors.userBubbleText
            else -> colors.assistantBubbleText
        }

        Column(
            modifier = Modifier.fillMaxWidth(),
            horizontalAlignment = if (item.isUser) Alignment.End else Alignment.Start
        ) {
            // Inter-bot attribution is rendered solely as centered ChatRowModel.AgentCommRow rows
            // in ChatScreen (no bubble under attribution). Only keep override fallback for previews.
            if (!isLiftPreview && !suppressAttribution && attributionPeersOverride != null && attributionPeersOverride.isNotEmpty()) {
                AgentCommEventRow(
                    peers = attributionPeersOverride,
                    allAgents = allAgents,
                    gatewayUrl = gatewayUrl,
                    onClick = onClickAgentAttribution?.let { cb ->
                        {
                            val primary = attributionPeersOverride.first()
                            cb(primary.peerId, primary.peerAgent, primary.peerName)
                        }
                    }
                )
            }

            // Avatar + muted / author-tinted sender name ONLY on first bubble of run (`!isSameRunAsPrev`)
            val shouldRenderAuthorName = !isLiftPreview && showGroupAuthor && !isSameRunAsPrev && !item.isUser && !authorDisplayName.isNullOrBlank()
            if (shouldRenderAuthorName) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                    modifier = Modifier
                        .padding(start = 2.dp, bottom = 4.dp)
                        .then(
                            if (onClickGroupMember != null) {
                                Modifier.clickable { onClickGroupMember(speakerBot, authorDisplayName!!) }
                            } else Modifier
                        )
                ) {
                    Box(modifier = Modifier.clip(CircleShape)) {
                        if (speakerBot != null) {
                            AgentAvatar(
                                agent = speakerBot,
                                allAgents = allAgents,
                                gatewayUrl = gatewayUrl,
                                size = 20.dp,
                                showRunningDot = false,
                                livingState = dev.rokbot.app.ui.components.BotLivingState.IDLE
                            )
                        } else {
                            RokBotLivingAvatar(
                                id = item.author?.id?.takeIf { it.isNotBlank() } ?: authorDisplayName ?: item.entryId,
                                size = 20.dp
                            )
                        }
                    }
                    Text(
                        text = authorDisplayName!!,
                        color = authorTint?.strong ?: colors.textSecondary,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                }
            }

            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = if (item.isUser) Arrangement.End else Arrangement.Start,
                verticalAlignment = Alignment.Top
            ) {

                val hasQuote = !item.replyTo.isNullOrBlank()
                val hasEditedBadge = item.editedAtMs != null && item.editedAtMs > 0L
                val sanitizedContent = remember(item.content, item.isUser) {
                    if (item.isUser) item.content else TranscriptNormalizer.stripThinkingTags(item.content)
                }
                val linkLift = remember(sanitizedContent, item.isStreaming, showLinkPreviews) {
                    if (showLinkPreviews) applyLinkLift(sanitizedContent, item.isStreaming)
                    else LinkLiftResult(sanitizedContent, emptyList(), false)
                }
                val displayContent = linkLift.displayContent
                val imageAttachments = remember(item.attachments) { item.attachments.filter { isImageAttachment(it) } }
                val nonImageAttachments = remember(item.attachments) { item.attachments.filterNot { isImageAttachment(it) } }
                val hasAudioAttachment = remember(nonImageAttachments) { nonImageAttachments.any { isAudioAttachment(it) } }
                val isTextOnlyVoiceMemo = !item.isUser && item.voiceMemo && !hasAudioAttachment && displayContent.isNotBlank()
                val suppressVoiceMemoText = item.voiceMemo && (hasAudioAttachment || isTextOnlyVoiceMemo)

                val hasTextBubble = if (suppressVoiceMemoText && !hasQuote && !hasEditedBadge) {
                    false
                } else if (linkLift.omitEmptyBubble && !hasQuote && !hasEditedBadge) {
                    false
                } else if (displayContent.isBlank() && !hasQuote && !hasEditedBadge &&
                    (imageAttachments.isNotEmpty() || nonImageAttachments.isNotEmpty() || !item.isUser)
                ) {
                    false
                } else {
                    (!suppressVoiceMemoText && displayContent.isNotBlank()) || hasQuote || hasEditedBadge || item.attachments.isEmpty() || item.isStreaming
                }

                val screenWidthDp = LocalConfiguration.current.screenWidthDp.dp
                val containerMaxWidth = (screenWidthDp - 24.dp).coerceAtLeast(200.dp)
                val gutterGatedMax = (containerMaxWidth - 44.dp).coerceAtLeast(180.dp)
                val ninetyPctMax = containerMaxWidth * 0.90f
                val bubbleMaxWidth = if (isLiftPreview) containerMaxWidth else minOf(gutterGatedMax, ninetyPctMax)
                Box(
                    modifier = Modifier.fillMaxWidth()
                ) {

                    Column(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalAlignment = if (item.isUser) Alignment.End else Alignment.Start
                    ) {
                        // ReplyQuote — Plan A Whisper Hairline (borderless single-line cue)
                        if (!isLiftPreview && hasQuote) {
                            ReplyQuotePill(
                                isUser = item.isUser,
                                author = quotedAuthor,
                                excerpt = quotedPreview,
                                attachment = quotedAttachment,
                                agentId = agentId,
                                gatewayUrl = gatewayUrl,
                                iconTint = if (!item.isUser && botTint.enabled) botTint.strong else colors.textMuted,
                                onClick = onClickQuote,
                                modifier = Modifier.widthIn(max = 270.dp)
                            )
                            Spacer(Modifier.height(4.dp))
                        }

                        // Text-only Assistant Voice Memo (Option A: renders VoiceMemoPellet even without audio file!)
                        if (isTextOnlyVoiceMemo) {
                            val textOnlyRef = remember(item.entryId, item.content) {
                                AttachmentRef(
                                    kind = "audio",
                                    fileName = "voice_memo.mp3",
                                    transcript = item.content,
                                    durationMs = estimateSpokenDurationMs(item.content)
                                )
                            }
                            Box(
                                modifier = (if (!hasTextBubble && nonImageAttachments.isEmpty() && imageAttachments.isEmpty()) bubbleModifier else Modifier)
                                    .widthIn(max = bubbleMaxWidth)
                                    .then(if (sendingAlpha < 1f) Modifier.alpha(sendingAlpha) else Modifier)
                            ) {
                                VoiceMemoPellet(
                                    ref = textOnlyRef,
                                    agentId = agentId,
                                    repository = repository,
                                    entryId = item.entryId,
                                    transcript = item.content,
                                    initialDurationMs = textOnlyRef.durationMs,
                                    onOpenTranscript = onOpenVoiceMemoTranscript?.let { cb ->
                                        { cb(textOnlyRef, item.content) }
                                    },
                                    attachmentIndex = -1
                                )
                            }
                            if (hasTextBubble || nonImageAttachments.isNotEmpty()) {
                                Spacer(Modifier.height(8.dp))
                            }
                        }

                val shownNonImageAttachments = remember(nonImageAttachments, hideMediaInPreview) {
                    if (hideMediaInPreview) nonImageAttachments.filterNot { isVideoAttachment(it) }
                    else nonImageAttachments
                }
                val isMediaOnlyEntry = !hasTextBubble && !isTextOnlyVoiceMemo

                        // Non-image attachments (files, audio, video) outside above text bubble
                        if (shownNonImageAttachments.isNotEmpty()) {
                            Box(
                                modifier = (if (!hasTextBubble && imageAttachments.isEmpty()) bubbleModifier else Modifier)
                                    .widthIn(max = bubbleMaxWidth)
                                    .then(if (sendingAlpha < 1f) Modifier.alpha(sendingAlpha) else Modifier)
                            ) {
                                AttachmentListSection(
                                    attachments = shownNonImageAttachments,
                                    agentId = agentId,
                                    gatewayUrl = gatewayUrl,
                                    repository = repository,
                                    onOpenImage = onOpenImage,
                                    onOpenImageGallery = onOpenImageGallery,
                                    entryId = item.entryId,
                                    isUser = item.isUser,
                                    isVoiceMemo = item.voiceMemo,
                                    isMediaOnlyEntry = isMediaOnlyEntry,
                                    transcriptOverride = item.content.takeIf { it.isNotBlank() },
                                    onOpenVoiceMemoTranscript = onOpenVoiceMemoTranscript
                                )
                            }
                            if (hasTextBubble) {
                                Spacer(Modifier.height(8.dp))
                            }
                        }

                        if (hasTextBubble) {
                            if (item.isUser) {
                                Box(
                                    modifier = bubbleModifier
                                        .widthIn(max = bubbleMaxWidth)
                                        .then(if (isTextLifted) Modifier.graphicsLayer { alpha = 0f } else Modifier)
                                        .then(if (sendingAlpha < 1f) Modifier.alpha(sendingAlpha) else Modifier)
                                        .background(bubbleColor, bubbleShape)
                                ) {
                                    Column(modifier = Modifier.padding(horizontal = 14.dp, vertical = 8.dp)) {
                                        if (displayContent.isNotBlank()) {
                                            val findQuery = findHighlights.query.trim()
                                            val isActiveFind = findHighlights.activeEntryId == item.entryId
                                            CollapsibleUserMessage(
                                                entryId = item.entryId,
                                                displayContent = displayContent,
                                                textColor = textColor,
                                                allAgents = allAgents,
                                                gatewayUrl = gatewayUrl,
                                                findQuery = findQuery,
                                                isActiveFindEntry = isActiveFind,
                                                activeOccurrenceIndex = findHighlights.activeOccurrenceIndex,
                                                onClickBotChip = onClickBotChip
                                            )
                                        }
                                        if (hasEditedBadge) {
                                            Spacer(Modifier.height(3.dp))
                                            Text(
                                                text = tr("已编辑", "Edited"),
                                                color = textColor.copy(alpha = 0.6f),
                                                fontSize = 10.5.sp
                                            )
                                        }
                                    }
                                }
                            } else {
                                // Assistant: extract GFM tables outside text bubble into standalone TableCard!
                                val markdownSource = displayContent
                                val parsedBlocks = remember(markdownSource) { RokBotMarkdownParser.parseBlocks(markdownSource) }
                                val segments = remember(parsedBlocks) { RokBotMarkdownParser.segmentForBubbleAndTables(parsedBlocks) }
                                val findQuery = findHighlights.query.trim()
                                val isActiveFind = findHighlights.activeEntryId == item.entryId

                                if (segments.isEmpty()) {
                                    if (hasEditedBadge) {
                                        Box(
                                            modifier = bubbleModifier
                                                .widthIn(max = bubbleMaxWidth)
                                                .then(if (sendingAlpha < 1f) Modifier.alpha(sendingAlpha) else Modifier)
                                                .background(bubbleColor, bubbleShape)
                                        ) {
                                            Column(modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
                                                Text(
                                                    text = tr("已编辑", "Edited"),
                                                    color = textColor.copy(alpha = 0.6f),
                                                    fontSize = 10.5.sp
                                                )
                                            }
                                        }
                                    }
                                } else {
                                    Column(
                                        verticalArrangement = Arrangement.spacedBy(8.dp),
                                        horizontalAlignment = Alignment.Start
                                    ) {
                                        segments.forEachIndexed { segIdx, seg ->
                                            val isLastSeg = segIdx == segments.lastIndex
                                            when (seg) {
                                                is RichSegment.BubbleBlocks -> {
                                                    Box(
                                                        modifier = (if (segIdx == 0) bubbleModifier else Modifier)
                                                            .widthIn(max = bubbleMaxWidth)
                                                            .then(if (isTextLifted) Modifier.graphicsLayer { alpha = 0f } else Modifier)
                                                            .then(if (sendingAlpha < 1f) Modifier.alpha(sendingAlpha) else Modifier)
                                                            .background(bubbleColor, bubbleShape)
                                                    ) {
                                                        Column(modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp)) {
                                                            RokBotMarkdownBlocks(
                                                                blocks = seg.blocks,
                                                                textColor = textColor,
                                                                isStreaming = item.isStreaming && isLastSeg,
                                                                entryId = item.entryId,
                                                                allAgents = allAgents,
                                                                gatewayUrl = gatewayUrl,
                                                                isGroupChat = isGroupChat,
                                                                onClickBotChip = onClickBotChip,
                                                                wrapContentWidth = true
                                                            )
                                                            if (hasEditedBadge && isLastSeg) {
                                                                Spacer(Modifier.height(3.dp))
                                                                Text(
                                                                    text = tr("已编辑", "Edited"),
                                                                    color = textColor.copy(alpha = 0.6f),
                                                                    fontSize = 10.5.sp
                                                                )
                                                            }
                                                        }
                                                    }
                                                }
                                                is RichSegment.StandaloneTable -> {
                                                    StandaloneTableCard(
                                                        table = seg.table,
                                                        textColor = textColor,
                                                        allAgents = allAgents,
                                                        gatewayUrl = gatewayUrl,
                                                        onClickBotChip = onClickBotChip,
                                                        findQuery = findQuery,
                                                        isActiveFindEntry = isActiveFind,
                                                        activeOccurrenceIndex = findHighlights.activeOccurrenceIndex,
                                                        modifier = (if (segIdx == 0) bubbleModifier else Modifier)
                                                            .widthIn(max = containerMaxWidth)
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        // AfterBubbleImages OUTSIDE below bubble (6.dp gap)
                        if (!hideMediaInPreview && imageAttachments.isNotEmpty()) {
                            if (hasTextBubble || shownNonImageAttachments.isNotEmpty()) {
                                Spacer(Modifier.height(8.dp))
                            }
                            Box(
                                modifier = (if (!hasTextBubble) bubbleModifier else Modifier)
                                    .widthIn(max = bubbleMaxWidth)
                                    .then(if (sendingAlpha < 1f) Modifier.alpha(sendingAlpha) else Modifier)
                            ) {
                                AttachmentListSection(
                                    attachments = imageAttachments,
                                    agentId = agentId,
                                    gatewayUrl = gatewayUrl,
                                    repository = repository,
                                    onOpenImage = onOpenImage,
                                    onOpenImageGallery = onOpenImageGallery,
                                    entryId = item.entryId,
                                    isMediaOnlyEntry = isMediaOnlyEntry
                                )
                            }
                        }

                        // Inline Canvas preview cards for completed messages containing canvas links
                        val canvasRefs = remember(item.content, item.isStreaming, showLinkPreviews) {
                            if (showLinkPreviews && !item.isStreaming) extractCanvasLinkRefs(item.content) else emptyList()
                        }
                        if (canvasRefs.isNotEmpty()) {
                            Column(
                                modifier = Modifier
                                    .padding(top = 6.dp)
                                    .widthIn(max = minOf(bubbleMaxWidth, 320.dp)),
                                verticalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                canvasRefs.forEach { cRef ->
                                    CanvasPreviewCard(ref = cRef)
                                }
                            }
                        }

                        // Link preview cards directly below bubble when message finished streaming
                        val externalPreviewUrls = remember(linkLift.urls, canvasRefs) {
                            val canvasUrls = canvasRefs.map { it.rawUrl }.toSet()
                            linkLift.urls.filterNot { u -> u in canvasUrls || u.contains("/canvas/app/", ignoreCase = true) }
                        }
                        if (showLinkPreviews && !item.isStreaming && externalPreviewUrls.isNotEmpty()) {
                            MessageLinkPreviewsColumn(
                                urls = externalPreviewUrls,
                                repository = repository,
                                fallbackToCompactUrl = linkLift.omitEmptyBubble,
                                modifier = Modifier
                                    .padding(top = 6.dp)
                                    .widthIn(max = minOf(bubbleMaxWidth, 320.dp))
                            )
                        }

                        if (!isLiftPreview && item.reactions.isNotEmpty()) {
                            MessageReactionBar(
                                reactions = item.reactions,
                                currentUserId = currentUserId,
                                alignEnd = item.isUser,
                                overlapBubbleBottom = hasTextBubble || imageAttachments.isNotEmpty() || nonImageAttachments.isNotEmpty(),
                                onToggle = onToggleReaction
                            )
                        }

                        if (!isLiftPreview && item.replyCount > 0) {
                            Spacer(Modifier.height(4.dp))
                            Surface(
                                shape = RoundedCornerShape(RokBotRadius.pill),
                                color = colors.bgSurface2,
                                border = BorderStroke(RokBotSize.border, colors.border)
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.CallSplit,
                                        contentDescription = null,
                                        tint = if (botTint.enabled) botTint.strong else sand.blueAccent,
                                        modifier = Modifier.size(13.dp)
                                    )
                                    Spacer(Modifier.width(4.dp))
                                    Text(
                                        text = tr("${item.replyCount} 条分支回复", "${item.replyCount} replies"),
                                        color = colors.textSecondary,
                                        fontSize = 11.5.sp,
                                        fontWeight = FontWeight.Medium
                                    )
                                }
                            }
                        }

                        when (item.localStatus) {
                            "queued" -> {
                                Row(
                                    modifier = Modifier.padding(top = 3.dp, end = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.Schedule,
                                        contentDescription = null,
                                        tint = colors.warning,
                                        modifier = Modifier.size(12.dp)
                                    )
                                    Spacer(Modifier.width(4.dp))
                                    Text(tr("等待网络…", "Queued…"), color = colors.warning, fontSize = 11.sp)
                                }
                            }
                            "failed" -> {
                                Row(
                                    modifier = Modifier
                                        .padding(top = 4.dp, end = 4.dp)
                                        .clickable(onClick = onRetry),
                                    verticalAlignment = Alignment.CenterVertically
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.Warning,
                                        contentDescription = null,
                                        tint = colors.danger,
                                        modifier = Modifier.size(14.dp)
                                    )
                                    Spacer(Modifier.width(4.dp))
                                    Text(
                                        text = tr("点按重试", "Tap to retry"),
                                        color = colors.danger,
                                        fontSize = 12.sp,
                                        fontWeight = FontWeight.Medium
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ReplyQuotePill(
    isUser: Boolean,
    author: String?,
    excerpt: String?,
    attachment: AttachmentRef?,
    agentId: String,
    gatewayUrl: String?,
    iconTint: Color,
    onClick: (() -> Unit)?,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val isImageAtt = attachment != null && isImageAttachment(attachment)
    val thumbSource = remember(attachment, agentId, gatewayUrl, isImageAtt) {
        if (!isImageAtt || attachment == null) null
        else peekResolvedAttachmentImageSourceMemoryOnly(
            ref = attachment,
            agentId = agentId,
            hostKey = gatewayUrl?.trimEnd('/').orEmpty().ifBlank { "default" }
        )
    }
    val resolvedExcerpt = when {
        !excerpt.isNullOrBlank() -> excerpt
        attachment != null -> attachment.resolvedName.takeIf { it.isNotBlank() } ?: when {
            isImageAtt -> tr("图片", "Image")
            isVideoAttachment(attachment) -> tr("视频", "Video")
            isAudioAttachment(attachment) -> tr("语音消息", "Voice message")
            else -> tr("文件", "File")
        }
        else -> tr("引用了更早的消息", "Quoted earlier message")
    }
    val annotated = remember(author, resolvedExcerpt, colors.textSecondary, colors.textMuted) {
        buildAnnotatedString {
            val cleanAuthor = author?.takeIf { it.isNotBlank() }
            if (cleanAuthor != null) {
                withStyle(SpanStyle(color = colors.textSecondary, fontWeight = FontWeight.Medium)) {
                    append(cleanAuthor)
                }
                withStyle(SpanStyle(color = colors.textMuted)) {
                    append(" · ")
                }
            }
            withStyle(SpanStyle(color = colors.textMuted)) {
                append(resolvedExcerpt)
            }
        }
    }
    val mediaIcon = if (thumbSource == null && excerpt.isNullOrBlank() && attachment != null) {
        when {
            isImageAtt -> Icons.Rounded.Image
            isVideoAttachment(attachment) -> Icons.Rounded.Videocam
            isAudioAttachment(attachment) -> Icons.Rounded.GraphicEq
            else -> Icons.Rounded.AttachFile
        }
    } else null

    Row(
        modifier = modifier
            .clip(RoundedCornerShape(8.dp))
            .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
            .padding(horizontal = 4.dp, vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp)
    ) {
        if (!isUser) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.Reply,
                contentDescription = null,
                tint = iconTint,
                modifier = Modifier.size(12.dp)
            )
        }
        if (thumbSource != null) {
            val context = LocalContext.current
            val imageModel = remember(thumbSource.first, thumbSource.second, context) {
                if (thumbSource.second.isEmpty()) thumbSource.first
                else {
                    val headers = NetworkHeaders.Builder().apply {
                        thumbSource.second.forEach { (k, v) -> set(k, v) }
                    }.build()
                    ImageRequest.Builder(context)
                        .data(thumbSource.first)
                        .httpHeaders(headers)
                        .build()
                }
            }
            AsyncImage(
                model = imageModel,
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier
                    .size(15.dp)
                    .clip(RoundedCornerShape(4.dp))
                    .border(0.5.dp, sand.hairlineRing, RoundedCornerShape(4.dp))
            )
        } else if (mediaIcon != null) {
            Icon(
                imageVector = mediaIcon,
                contentDescription = null,
                tint = colors.textMuted,
                modifier = Modifier.size(12.dp)
            )
        }
        Text(
            text = annotated,
            fontSize = 12.sp,
            lineHeight = 16.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f, fill = false)
        )
        if (isUser) {
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.Reply,
                contentDescription = null,
                tint = iconTint,
                modifier = Modifier
                    .size(12.dp)
                    .graphicsLayer { scaleX = -1f }
            )
        }
    }
}

/**
 * Borderless centered cross-bot attribution row (`18.dp` avatar, `13.sp` textSecondary, `gap = 5.dp`;
 * overlapping up-to-3 avatar stack with `-5.dp` overlap + ring for multi-peer).
 */
@Composable
fun AgentCommEventRow(
    peers: List<AgentCommPeer>,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    messageCount: Int = 1,
    onClick: (() -> Unit)? = null,
    modifier: Modifier = Modifier
) {
    if (peers.isEmpty()) return
    val colors = RokBotPalette
    val primary = peers.first()
    val distinctPeers = remember(peers) { peers.distinctBy { it.peerId }.take(3) }
    val directionLabel = when {
        messageCount > 1 -> tr("${messageCount} 条消息，与", "$messageCount messages with")
        primary.isFrom -> tr("消息来自", "From")
        else -> tr("已发消息给", "Messaged")
    }
    val namesText = remember(distinctPeers) {
        distinctPeers.joinToString(", ") { it.peerName }
    }

    Box(
        modifier = modifier
            .fillMaxWidth()
            .padding(bottom = 6.dp),
        contentAlignment = Alignment.Center
    ) {
        Row(
            modifier = Modifier
                .clip(RoundedCornerShape(RokBotRadius.pill))
                .then(if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier)
                .padding(horizontal = 8.dp, vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp)
        ) {
            Text(
                text = directionLabel,
                color = colors.textSecondary,
                fontSize = 13.sp,
                fontWeight = FontWeight.Normal
            )
            if (distinctPeers.size == 1) {
                val p = distinctPeers.first()
                if (p.peerAgent != null) {
                    AgentAvatar(
                        agent = p.peerAgent,
                        allAgents = allAgents,
                        gatewayUrl = gatewayUrl,
                        size = 18.dp,
                        showRunningDot = false,
                        livingState = dev.rokbot.app.ui.components.BotLivingState.IDLE
                    )
                } else {
                    RokBotLivingAvatar(id = p.peerId, size = 18.dp)
                }
            } else {
                Row(
                    horizontalArrangement = Arrangement.spacedBy((-5).dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    distinctPeers.forEach { p ->
                        Box(
                            modifier = Modifier
                                .size(21.dp)
                                .clip(CircleShape)
                                .background(colors.bgPaper)
                                .padding(1.5.dp),
                            contentAlignment = Alignment.Center
                        ) {
                            if (p.peerAgent != null) {
                                AgentAvatar(
                                    agent = p.peerAgent,
                                    allAgents = allAgents,
                                    gatewayUrl = gatewayUrl,
                                    size = 18.dp,
                                    showRunningDot = false,
                                    livingState = dev.rokbot.app.ui.components.BotLivingState.IDLE
                                )
                            } else {
                                RokBotLivingAvatar(id = p.peerId, size = 18.dp)
                            }
                        }
                    }
                }
            }
            Text(
                text = namesText,
                color = colors.textSecondary,
                fontSize = 13.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

/**
 * Scaled sandboxed inline preview card for Canvas artifacts/links (`rokbot://app/v1/canvas/...` or
 * `<host>/canvas/app/<uuid>`). Renders scaled sandboxed preview with bottom fade + `PagePreviewFooter`;
 * tapping opens `CanvasActivity`.
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
fun CanvasPreviewCard(
    ref: CanvasLinkRef,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val context = LocalContext.current
    val haptics = rememberRokBotHaptics()
    val scrollSignal = LocalChatScrollSignal.current
    val canvasCacheKey = "${ref.canvasId}:${colors.isDark}"
    val cachedCanvas = remember(canvasCacheKey) {
        synchronized(canvasPreviewCache) { canvasPreviewCache.get(canvasCacheKey) }
    }
    var title by remember(canvasCacheKey) { mutableStateOf(cachedCanvas?.first) }
    var frameHtml by remember(canvasCacheKey) { mutableStateOf(cachedCanvas?.second) }
    var loading by remember(canvasCacheKey) { mutableStateOf(cachedCanvas == null) }

    LaunchedEffect(canvasCacheKey) {
        if (cachedCanvas != null) return@LaunchedEffect
        loading = true
        awaitChatScrollSettled(scrollSignal, settleMs = 120L)
        val res = withContext(Dispatchers.IO) {
            val metaTitle = runCatching {
                HostApiClient.getCanvas(context, ref.canvasId).optString("title").takeIf { it.isNotBlank() }
            }.getOrNull()
            val html = runCatching {
                HostApiClient.fetchCanvasFrame(context, ref.canvasId, colors.isDark)
            }.getOrNull()
            metaTitle to html
        }
        title = res.first
        frameHtml = res.second
        if (res.second != null) {
            synchronized(canvasPreviewCache) { canvasPreviewCache.put(canvasCacheKey, res.first to res.second!!) }
        }
        loading = false
    }

    val displayTitle = title ?: tr("交互式画布", "Interactive Canvas")
    val cardShape = RoundedCornerShape(20.dp)
    Surface(
        onClick = {
            haptics.tick()
            NativeActivityLauncher.launchCanvas(context, ref.canvasId, displayTitle)
        },
        shape = cardShape,
        color = colors.bgCard,
        border = BorderStroke(RokBotSize.border, colors.borderSubtle),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = modifier.fillMaxWidth()
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .aspectRatio(708f / 372f)
                    .background(colors.bgSurface2)
            ) {
                when {
                    loading -> ShimmerBox(modifier = Modifier.fillMaxSize())
                    !frameHtml.isNullOrBlank() -> {
                        val safeHtml = remember(frameHtml) {
                            wrapCanvasSandboxedHtml(frameHtml.orEmpty())
                        }
                        val webViewReady = rememberScrollSettledWebViewReady(ref.canvasId, settleMs = 140L)
                        if (webViewReady) {
                            AndroidView(
                                factory = { ctx ->
                                    val tagKey = "${ref.canvasId}:${colors.isDark}"
                                    WebView(ctx).apply {
                                        tag = tagKey
                                        setBackgroundColor(android.graphics.Color.TRANSPARENT)
                                        settings.javaScriptEnabled = true
                                        settings.allowFileAccess = false
                                        settings.allowContentAccess = false
                                        @Suppress("DEPRECATION")
                                        settings.allowFileAccessFromFileURLs = false
                                        @Suppress("DEPRECATION")
                                        settings.allowUniversalAccessFromFileURLs = false
                                        settings.domStorageEnabled = false
                                        settings.databaseEnabled = false
                                        settings.blockNetworkLoads = true
                                        settings.setGeolocationEnabled(false)
                                        settings.setSupportMultipleWindows(false)
                                        settings.javaScriptCanOpenWindowsAutomatically = false
                                        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                                        settings.useWideViewPort = true
                                        settings.loadWithOverviewMode = true
                                        CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
                                        setInitialScale(50)
                                        webViewClient = object : WebViewClient() {
                                            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean = true
                                            override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
                                                if (isAllowedInlineCanvasResourceUrl(request?.url?.toString())) return null
                                                return WebResourceResponse("text/plain", "UTF-8", ByteArrayInputStream(ByteArray(0)))
                                            }
                                        }
                                        loadDataWithBaseURL(CANVAS_SANDBOX_BASE_URL, safeHtml, "text/html", "UTF-8", null)
                                    }
                                },
                                update = { wv ->
                                    val tagKey = "${ref.canvasId}:${colors.isDark}"
                                    if (wv.tag != tagKey) {
                                        wv.tag = tagKey
                                        wv.loadDataWithBaseURL(CANVAS_SANDBOX_BASE_URL, safeHtml, "text/html", "UTF-8", null)
                                    }
                                },
                                onRelease = { wv ->
                                    wv.stopLoading()
                                    wv.destroy()
                                },
                                modifier = Modifier.fillMaxSize()
                            )
                        } else {
                            Box(modifier = Modifier.fillMaxSize().background(colors.bgSurface2))
                        }
                    }
                    else -> {
                        Box(modifier = Modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
                            Icon(
                                imageVector = Icons.Rounded.Web,
                                contentDescription = null,
                                tint = colors.textMuted,
                                modifier = Modifier.size(32.dp)
                            )
                        }
                    }
                }
                // Intercept touch & apply bottom gradient fade into PagePreviewFooter
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .clickable {
                            haptics.tick()
                            NativeActivityLauncher.launchCanvas(context, ref.canvasId, displayTitle)
                        }
                )
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth()
                        .height(42.dp)
                        .background(
                            Brush.verticalGradient(
                                colors = listOf(Color.Transparent, colors.bgCard)
                            )
                        )
                )
            }
            HorizontalDivider(thickness = 0.5.dp, color = sand.strokeSoft)
            // PagePreviewFooter
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp)
            ) {
                Box(
                    modifier = Modifier
                        .size(40.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.blueAccent.copy(alpha = 0.12f)),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        imageVector = Icons.Rounded.AutoAwesome,
                        contentDescription = null,
                        tint = colors.blueAccent,
                        modifier = Modifier.size(18.dp)
                    )
                }
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(1.dp)) {
                    Text(
                        text = displayTitle,
                        color = colors.textPrimary,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis
                    )
                    Text(
                        text = tr("画布", "Page"),
                        color = colors.textMuted,
                        fontSize = 13.sp,
                        maxLines = 1
                    )
                }
                Surface(
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = colors.bgSurface2,
                    shadowElevation = 0.dp,
                    tonalElevation = 0.dp
                ) {
                    Text(
                        text = tr("打开", "Open"),
                        color = colors.textPrimary,
                        fontSize = 12.5.sp,
                        fontWeight = FontWeight.Medium,
                        modifier = Modifier.padding(horizontal = 11.dp, vertical = 5.dp)
                    )
                }
            }
        }
    }
}

internal fun wrapCanvasSandboxedHtml(rawHtml: String): String = injectCanvasSandboxCsp(rawHtml)

/**
 * Persisted reaction pills (`👍`, `❤️ 2`) rendered directly under a bubble:
 * - Overlaps bubble bottom edge by `-8.dp` with `2.dp` `bgPaper` halo cutout
 * - Hides count when `count == 1`
 * - 2-stage landing flight animation
 */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun MessageReactionBar(
    reactions: Map<String, List<String>>,
    currentUserId: String,
    alignEnd: Boolean,
    overlapBubbleBottom: Boolean = true,
    onToggle: ((String) -> Unit)?
) {
    val colors = RokBotPalette
    val botTint = LocalBotTint.current
    val view = LocalView.current
    val density = LocalDensity.current
    val activeAccent = if (botTint.enabled) botTint.strong else colors.blueAccent
    val activeFill = if (botTint.enabled) botTint.pale else colors.blueAccent.copy(alpha = if (colors.isDark) 0.26f else 0.14f)
    val liftY = if (overlapBubbleBottom) (-8).dp else 4.dp

    FlowRow(
        modifier = Modifier
            .offset(y = liftY)
            .zIndex(2f)
            .padding(start = 6.dp, end = 6.dp)
            .widthIn(max = 320.dp),
        horizontalArrangement = Arrangement.spacedBy(5.dp, if (alignEnd) Alignment.End else Alignment.Start),
        verticalArrangement = Arrangement.spacedBy(4.dp)
    ) {
        reactions.forEach { (emoji, users) ->
            if (users.isEmpty()) return@forEach
            val mine = currentUserId.isNotBlank() && currentUserId in users
            val initialSig = remember(emoji) { users.size to mine }
            var everMutated by remember(emoji) { mutableStateOf(false) }
            val currentSig = users.size to mine
            val needsAnim = everMutated || currentSig != initialSig
            val popAnim = if (needsAnim) remember(emoji) { Animatable(1f) } else null
            val flightY = if (needsAnim) remember(emoji) { Animatable(0f) } else null
            if (needsAnim && popAnim != null && flightY != null) {
                LaunchedEffect(emoji, currentSig) {
                    everMutated = true
                    launch {
                        flightY.snapTo(-with(density) { 8.dp.toPx() })
                        flightY.animateTo(0f, spring(dampingRatio = 0.72f, stiffness = 420f))
                    }
                    popAnim.snapTo(0.84f)
                    popAnim.animateTo(1.16f, tween(durationMillis = 120, easing = FastOutSlowInEasing))
                    popAnim.animateTo(1f, spring(dampingRatio = 0.65f, stiffness = 480f))
                }
            }
            Box(
                modifier = Modifier
                    .graphicsLayer {
                        val s = popAnim?.value ?: 1f
                        scaleX = s
                        scaleY = s
                        translationY = flightY?.value ?: 0f
                    }
                    .clip(RoundedCornerShape(RokBotRadius.pill))
                    .border(2.dp, colors.bgPaper, RoundedCornerShape(RokBotRadius.pill))
                    .padding(2.dp)
            ) {
                Surface(
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = if (mine) activeFill else colors.bgSurface2,
                    border = BorderStroke(
                        if (mine) 1.dp else 0.5.dp,
                        if (mine) activeAccent.copy(alpha = 0.55f) else colors.border
                    ),
                    modifier = Modifier
                        .clip(RoundedCornerShape(RokBotRadius.pill))
                        .then(
                            if (onToggle != null) {
                                Modifier.clickable {
                                    RokBotHaptics.emojiPop(view)
                                    onToggle(emoji)
                                }
                            } else Modifier
                        )
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Text(emoji, fontSize = 14.sp)
                        if (users.size > 1) {
                            Spacer(Modifier.width(4.dp))
                            Text(
                                text = users.size.toString(),
                                color = if (mine) activeAccent else colors.textSecondary,
                                fontSize = 12.sp,
                                fontWeight = if (mine) FontWeight.SemiBold else FontWeight.Medium,
                                style = TextStyle(fontFeatureSettings = "tnum")
                            )
                        }
                    }
                }
            }
        }
    }
}

private fun formatUserMentions(
    raw: String,
    textColor: Color,
    mentionTint: Color,
    allAgents: List<AgentSummary> = emptyList(),
    isDark: Boolean = false
): AnnotatedString = buildAnnotatedString {
    val regex = Regex("@[A-Za-z0-9_\\u4E00-\\u9FFF-]+")
    var last = 0
    for (m in regex.findAll(raw)) {
        if (m.range.first > last) {
            withStyle(SpanStyle(color = textColor)) {
                append(raw.substring(last, m.range.first))
            }
        }
        val handle = m.value.drop(1)
        val matched = allAgents.find { it.id.equals(handle, ignoreCase = true) || it.name.equals(handle, ignoreCase = true) }
        val display = matched?.name?.takeIf { it.isNotBlank() }?.let { "@$it" } ?: m.value
        val chipColor = when {
            textColor == Color.White -> Color(0xFF93C5FD)
            matched != null -> BotHues.forAgent(matched, isDark).strong
            else -> mentionTint
        }
        withStyle(
            SpanStyle(
                color = chipColor,
                fontWeight = FontWeight.SemiBold,
                background = textColor.copy(alpha = 0.14f)
            )
        ) {
            append(" $display ")
        }
        last = m.range.last + 1
    }
    if (last < raw.length) {
        withStyle(SpanStyle(color = textColor)) {
            append(raw.substring(last))
        }
    }
}

@Composable
fun WorkingStepPill(
    label: String? = null,
    activeGroupMembers: List<AgentSummary> = emptyList(),
    allAgents: List<AgentSummary> = emptyList(),
    gatewayUrl: String? = null,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val botTint = LocalBotTint.current
    val resolvedLabel = when {
        activeGroupMembers.size == 1 -> {
            val n = activeGroupMembers.first().name.ifBlank { activeGroupMembers.first().id }
            label?.takeIf { it.isNotBlank() }?.let { "$n · $it" } ?: tr("$n 正在回复…", "$n is replying…")
        }
        activeGroupMembers.size > 1 -> {
            tr("${activeGroupMembers.size} 位成员正在推进…", "${activeGroupMembers.size} members working…")
        }
        !label.isNullOrBlank() -> label
        else -> tr("正在一点点推进…", "Working step by step…")
    }

    Surface(
        shape = RoundedCornerShape(RokBotRadius.pill),
        color = colors.bgSurface2,
        border = BorderStroke(RokBotSize.border, colors.borderSubtle),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = modifier
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            if (activeGroupMembers.isNotEmpty()) {
                Row(horizontalArrangement = Arrangement.spacedBy((-6).dp)) {
                    activeGroupMembers.take(3).forEach { member ->
                        AgentAvatar(
                            agent = member,
                            allAgents = allAgents,
                            gatewayUrl = gatewayUrl,
                            size = 20.dp,
                            showRunningDot = false
                        )
                    }
                }
            } else {
                RokBotLivingAvatar(
                    id = "working_mini_orb",
                    style = BotAvatarStyle.orb,
                    shapeKey = "blob",
                    baseColor = if (botTint.enabled) botTint.strong else colors.blueAccent,
                    size = 20.dp,
                    isActive = true
                )
            }
            Spacer(Modifier.width(8.dp))
            Text(
                text = resolvedLabel,
                color = colors.textSecondary,
                fontSize = 13.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis
            )
        }
    }
}

@Composable
fun UserAttachmentTileView(
    item: NormalizedChatItem.UserAttachmentTile,
    agentId: String,
    gatewayUrl: String?,
    repository: ChatRepository,
    onOpenImage: (String) -> Unit,
    onOpenImageGallery: ((List<MediaLightboxItem>, Int) -> Unit)? = null,
    onOpenVoiceMemoTranscript: ((AttachmentRef, String?) -> Unit)? = null,
    currentUserId: String = "",
    onToggleReaction: ((String) -> Unit)? = null,
    bubbleModifier: Modifier = Modifier
) {
    val ref = remember(item) {
        AttachmentRef(
            path = item.filePath,
            fileName = item.fileName,
            mimeType = item.mimeType,
            width = item.width,
            height = item.height,
            sizeBytes = item.sizeBytes,
            durationMs = item.durationMs,
            peaks = item.peaks,
            transcript = item.transcript
        )
    }
    val allRefs = remember(item, ref) {
        if (item.attachments.isNotEmpty()) item.attachments else listOf(ref)
    }
    Column(
        modifier = Modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.End
    ) {
        Box(modifier = bubbleModifier.widthIn(max = 292.dp)) {
            AttachmentListSection(
                attachments = allRefs,
                agentId = agentId,
                gatewayUrl = gatewayUrl,
                repository = repository,
                onOpenImage = onOpenImage,
                onOpenImageGallery = onOpenImageGallery,
                entryId = item.entryId,
                isUser = true,
                isVoiceMemo = item.voiceMemo,
                isMediaOnlyEntry = !item.voiceMemo && allRefs.all { isImageAttachment(it) || isVideoAttachment(it) },
                transcriptOverride = item.transcript,
                onOpenVoiceMemoTranscript = onOpenVoiceMemoTranscript
            )
        }
        if (item.reactions.isNotEmpty()) {
            MessageReactionBar(
                reactions = item.reactions,
                currentUserId = currentUserId,
                alignEnd = true,
                overlapBubbleBottom = true,
                onToggle = onToggleReaction
            )
        }
    }
}

/**
 * Computes an exact bounded dp size for a single chat image so `Modifier.clip(RoundedCornerShape(16.dp))`
 * always rounds all four corners inside the rendered box (never overflowing `heightIn`/`widthIn`
 * via Compose's unconstrained `aspectRatio` fallback on tall portrait phone screenshots).
 */
internal fun computeSingleImageSizeDp(
    aspectRatio: Float?,
    maxWidthDp: Float = 264f,
    maxHeightDp: Float = 300f,
    minWidthDp: Float = 140f,
    minHeightDp: Float = 120f
): Pair<Float, Float> {
    if (aspectRatio == null || !aspectRatio.isFinite() || aspectRatio <= 0f) {
        return 240f to 240f
    }
    val r = aspectRatio.coerceIn(0.45f, 2.2f)
    var w = maxWidthDp
    var h = w / r
    if (h > maxHeightDp) {
        h = maxHeightDp
        w = h * r
    }
    return w.coerceIn(minWidthDp, maxWidthDp) to h.coerceIn(minHeightDp, maxHeightDp)
}

internal fun stripThumbnailQueryParams(url: String): String {
    if (!url.contains("/local/attachments/stream")) return url
    val hashIdx = url.indexOf('#')
    val fragment = if (hashIdx >= 0) url.substring(hashIdx) else ""
    val withoutHash = if (hashIdx >= 0) url.substring(0, hashIdx) else url
    val qIdx = withoutHash.indexOf('?')
    if (qIdx < 0) return url
    val base = withoutHash.substring(0, qIdx)
    val query = withoutHash.substring(qIdx + 1)
    if (query.isEmpty()) return base + fragment
    val kept = query.split('&').filter { part ->
        if (part.isEmpty()) {
            false
        } else {
            val eqIdx = part.indexOf('=')
            val key = if (eqIdx >= 0) part.substring(0, eqIdx) else part
            key != "w" && key != "q"
        }
    }
    return if (kept.isEmpty()) base + fragment else "$base?${kept.joinToString("&")}$fragment"
}

@Composable
private fun AttachmentListSection(
    attachments: List<AttachmentRef>,
    agentId: String,
    gatewayUrl: String?,
    repository: ChatRepository,
    onOpenImage: (String) -> Unit,
    onOpenImageGallery: ((List<MediaLightboxItem>, Int) -> Unit)? = null,
    entryId: String? = null,
    isUser: Boolean = false,
    isVoiceMemo: Boolean = false,
    isMediaOnlyEntry: Boolean = false,
    transcriptOverride: String? = null,
    onOpenVoiceMemoTranscript: ((AttachmentRef, String?) -> Unit)? = null
) {
    val colors = RokBotPalette
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    var lightboxGallery by remember { mutableStateOf<Pair<List<MediaLightboxItem>, Int>?>(null) }
    var previewFileRef by remember { mutableStateOf<AttachmentRef?>(null) }
    var fileMenuRef by remember { mutableStateOf<AttachmentRef?>(null) }

    fun openGalleryAt(imageRefs: List<AttachmentRef>, resolvedMap: Map<Int, Pair<String, Map<String, String>>>, index: Int, resolvedSrc: String) {
        val hostStorageKey = repository.api.currentHostStorageKey()
        val galleryItems = imageRefs.mapIndexed { idx, refItem ->
            val cachedPair = resolvedMap[idx]?.takeIf { isDirectlyLoadableMediaSource(it.first) }
                ?: if (idx == index && isDirectlyLoadableMediaSource(resolvedSrc)) {
                    resolvedSrc to emptyMap()
                } else {
                    peekResolvedAttachmentImageSource(refItem, agentId, context, hostStorageKey, "full")
                }
            val fullResSource = cachedPair?.first?.let(::stripThumbnailQueryParams).orEmpty()
            MediaLightboxItem(
                source = fullResSource,
                name = refItem.resolvedName,
                caption = refItem.caption,
                mimeType = refItem.resolvedMime ?: "image/png",
                headers = cachedPair?.second ?: emptyMap(),
                attachmentKey = makeAttachmentLightboxKey(refItem.sourceEntryId ?: entryId, refItem, idx),
                rawPath = refItem.resolvedPath,
                lazyResolver = {
                    resolveAttachmentImageSource(refItem, agentId, repository, context = context)
                        ?: resolveAttachmentImageSource(refItem, agentId, repository, forceRpcFallback = true, context = context)
                },
                fallbackResolver = {
                    markImageStreamUnsupported(repository)
                    evictResolvedAttachmentImageSource(agentId, refItem)
                    resolveAttachmentImageSource(refItem, agentId, repository, forceRpcFallback = true, context = context)
                }
            )
        }
        if (onOpenImageGallery != null) {
            onOpenImageGallery(galleryItems, index)
        } else if (imageRefs.size == 1 && galleryItems.first().headers.isEmpty() && isDirectlyLoadableMediaSource(galleryItems.first().source)) {
            onOpenImage(galleryItems.first().source)
        } else {
            lightboxGallery = galleryItems to index
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        val imageRefs = attachments.filter { isImageAttachment(it) }
        val otherRefs = attachments.filterNot { isImageAttachment(it) }

        if (imageRefs.isNotEmpty()) {
            val resolvedMap = remember(imageRefs) { HashMap<Int, Pair<String, Map<String, String>>>() }
            when (imageRefs.size) {
                1 -> {
                    val img = imageRefs.first()
                    val hostStorageKey = remember(repository) { repository.api.currentHostStorageKey() }
                    val aspectKey = remember(hostStorageKey, agentId, img.resolvedPath, img.dataUrl) {
                        img.resolvedPath?.takeIf { it.isNotBlank() }?.let { "$hostStorageKey|$agentId|$it" }
                            ?: img.dataUrl?.let { "data:${it.length}:${fastStringFingerprint(it)}" }
                    }
                    val explicitRatio = if (img.width != null && img.height != null && img.width > 0 && img.height > 0) {
                        img.width.toFloat() / img.height.toFloat()
                    } else null
                    val scrollSignal = LocalChatScrollSignal.current
                    var naturalRatio by remember(aspectKey) {
                        mutableStateOf(if (explicitRatio == null && aspectKey != null) peekCachedImageAspectRatio(aspectKey) else null)
                    }
                    var pendingRatio by remember(aspectKey) { mutableStateOf<Float?>(null) }
                    LaunchedEffect(pendingRatio, aspectKey) {
                        val next = pendingRatio ?: return@LaunchedEffect
                        awaitChatScrollSettled(scrollSignal, settleMs = 100L)
                        naturalRatio = next
                        pendingRatio = null
                    }
                    val (wDp, hDp) = computeSingleImageSizeDp(explicitRatio ?: naturalRatio)
                    val targetMaxPx = ((maxOf(wDp, hDp) * 2.2f).toInt()).coerceIn(240, 560)
                    val singleMod = Modifier.size(width = wDp.dp, height = hDp.dp)
                    val singleEntryId = img.sourceEntryId ?: entryId
                    val singleCaption = img.caption?.trim()?.takeIf { it.isNotBlank() }
                    Column(
                        horizontalAlignment = if (isUser) Alignment.End else Alignment.Start,
                        verticalArrangement = Arrangement.spacedBy(6.dp)
                    ) {
                        AttachmentImageCard(
                            ref = img,
                            agentId = agentId,
                            repository = repository,
                            targetMaxPx = targetMaxPx,
                            mediaTargetKey = mediaTargetKeyFor(singleEntryId, img, 0),
                            isMediaOnlyEntry = isMediaOnlyEntry,
                            onResolved = { src, headers -> resolvedMap[0] = src to headers },
                            onIntrinsicAspectRatio = { r ->
                                if (explicitRatio == null && r.isFinite() && r > 0f) {
                                    if (aspectKey != null) putCachedImageAspectRatio(aspectKey, r)
                                    if (naturalRatio == null || kotlin.math.abs(naturalRatio!! - r) > 0.02f) {
                                        if (!scrollSignal.isScrolling) {
                                            naturalRatio = r
                                        } else {
                                            pendingRatio = r
                                        }
                                    }
                                }
                            },
                            onOpenImage = { resolvedSrc ->
                                openGalleryAt(imageRefs, resolvedMap, 0, resolvedSrc)
                            },
                            modifier = singleMod
                        )
                        if (singleCaption != null) {
                            MediaCaptionBelowCard(
                                text = singleCaption,
                                sourceEntryId = singleEntryId,
                                targetKey = captionTargetKeyFor(singleEntryId, "img-0"),
                                isUser = isUser
                            )
                        }
                    }
                }
                2 -> {
                    ImagePairPile(
                        imageRefs = imageRefs,
                        agentId = agentId,
                        entryId = entryId,
                        isUser = isUser,
                        isMediaOnlyEntry = isMediaOnlyEntry,
                        repository = repository,
                        resolvedMap = resolvedMap,
                        onOpenAt = { idx, src -> openGalleryAt(imageRefs, resolvedMap, idx, src) }
                    )
                }
                else -> {
                    ImageFanPile(
                        imageRefs = imageRefs,
                        agentId = agentId,
                        entryId = entryId,
                        isUser = isUser,
                        isMediaOnlyEntry = isMediaOnlyEntry,
                        repository = repository,
                        resolvedMap = resolvedMap,
                        onOpenAt = { idx, src -> openGalleryAt(imageRefs, resolvedMap, idx, src) }
                    )
                }
            }
        }

        otherRefs.forEachIndexed { idx, ref ->
            when {
                isAudioAttachment(ref) && isVoiceMemo -> {
                    val audioAttachmentIdx = otherRefs.take(idx).count { isAudioAttachment(it) }
                    val resolvedTranscript = ref.transcript?.takeIf { it.isNotBlank() }
                        ?: transcriptOverride?.takeIf { it.isNotBlank() }
                    VoiceMemoPellet(
                        ref = ref,
                        agentId = agentId,
                        repository = repository,
                        entryId = entryId,
                        isUser = isUser,
                        transcript = resolvedTranscript,
                        initialDurationMs = ref.resolvedDurationMs,
                        peaks = ref.peaks,
                        onOpenTranscript = onOpenVoiceMemoTranscript?.let { cb ->
                            { cb(ref, resolvedTranscript) }
                        },
                        attachmentIndex = audioAttachmentIdx
                    )
                }
                isVideoAttachment(ref) -> {
                    val vidEntryId = ref.sourceEntryId ?: entryId
                    val vidCaption = ref.caption?.trim()?.takeIf { it.isNotBlank() }
                    Column(
                        horizontalAlignment = if (isUser) Alignment.End else Alignment.Start,
                        verticalArrangement = Arrangement.spacedBy(6.dp)
                    ) {
                        StreamingVideoAttachmentCard(
                            ref = ref,
                            agentId = agentId,
                            repository = repository,
                            mediaTargetKey = mediaTargetKeyFor(vidEntryId, ref, 100 + idx),
                            isMediaOnlyEntry = isMediaOnlyEntry
                        )
                        if (vidCaption != null) {
                            MediaCaptionBelowCard(
                                text = vidCaption,
                                sourceEntryId = vidEntryId,
                                targetKey = captionTargetKeyFor(vidEntryId, "vid-$idx"),
                                isUser = isUser
                            )
                        }
                    }
                }
                else -> {
                    FileAttachmentCardView(
                        ref = ref,
                        onClick = {
                            haptics.tick()
                            previewFileRef = ref
                        },
                        onLongPressShare = {
                            haptics.lightClick()
                            fileMenuRef = ref
                        }
                    )
                }
            }
        }
    }

    lightboxGallery?.let { (items, idx) ->
        MediaLightboxDialog(
            images = items,
            initialIndex = idx,
            onDismiss = { lightboxGallery = null }
        )
    }

    previewFileRef?.let { ref ->
        FilePreviewSheet(
            ref = ref,
            agentId = agentId,
            repository = repository,
            onDismiss = { previewFileRef = null },
            onOpenTranscript = onOpenVoiceMemoTranscript
        )
    }

    fileMenuRef?.let { target ->
        val fullName = target.resolvedName
        val extLabel = remember(fullName, target.resolvedMime) {
            val ext = fullName.substringAfterLast('.', "").uppercase()
            if (ext.isNotBlank() && ext.length <= 6) ext
            else classifyFileKind(fullName, target.resolvedMime).badge
        }
        val sizeLabel = target.resolvedSizeBytes?.takeIf { it > 0L }?.let(::formatAttachmentBytes)
        val metaLine = listOfNotNull(extLabel, sizeLabel).joinToString(" · ")
        ModalBottomSheet(
            onDismissRequest = { fileMenuRef = null },
            containerColor = colors.bgHeader,
            shape = SquircleSheetShape()
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .padding(horizontal = 16.dp, vertical = 6.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 8.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    FileKindIcon(fileName = fullName, mimeType = target.resolvedMime, size = 40.dp)
                    Spacer(Modifier.width(12.dp))
                    Column(modifier = Modifier.weight(1f)) {
                        Text(
                            text = fullName,
                            color = colors.textPrimary,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                            overflow = TextOverflow.MiddleEllipsis
                        )
                        if (metaLine.isNotBlank()) {
                            Text(
                                text = metaLine,
                                color = colors.textMuted,
                                fontSize = 12.sp,
                                maxLines = 1
                            )
                        }
                    }
                }
                HorizontalDivider(thickness = RokBotSize.divider, color = colors.borderSubtle)
                Spacer(Modifier.height(2.dp))

                AttachmentActionSheetRow(
                    icon = Icons.Rounded.Visibility,
                    label = tr("预览文件", "Preview"),
                    onClick = {
                        haptics.tick()
                        fileMenuRef = null
                        previewFileRef = target
                    }
                )
                AttachmentActionSheetRow(
                    icon = Icons.Rounded.Download,
                    label = tr("下载到本地", "Download"),
                    onClick = {
                        haptics.confirm()
                        fileMenuRef = null
                        scope.launch {
                            val ok = exportAttachmentToMediaStoreOrShare(context, target, agentId, repository, saveToGallery = true)
                            Toast.makeText(
                                context,
                                if (ok) {
                                    if (isZh) "已保存到「下载/RokBot」" else "Saved to Downloads/RokBot"
                                } else {
                                    if (isZh) "下载失败" else "Download failed"
                                },
                                Toast.LENGTH_SHORT
                            ).show()
                        }
                    }
                )
                AttachmentActionSheetRow(
                    icon = Icons.Rounded.Share,
                    label = tr("分享文件", "Share"),
                    onClick = {
                        haptics.tick()
                        fileMenuRef = null
                        scope.launch {
                            val ok = exportAttachmentToMediaStoreOrShare(context, target, agentId, repository, saveToGallery = false)
                            if (!ok) {
                                Toast.makeText(context, if (isZh) "无法分享此文件" else "Unable to share file", Toast.LENGTH_SHORT).show()
                            }
                        }
                    }
                )
                AttachmentActionSheetRow(
                    icon = Icons.AutoMirrored.Rounded.OpenInNew,
                    label = tr("用其他应用打开", "Open externally"),
                    onClick = {
                        haptics.tick()
                        fileMenuRef = null
                        scope.launch {
                            val ok = openAttachmentExternally(context, target, agentId, repository)
                            if (!ok) {
                                Toast.makeText(
                                    context,
                                    if (isZh) "无法用其他应用打开此文件" else "No app found to open this file",
                                    Toast.LENGTH_SHORT
                                ).show()
                            }
                        }
                    }
                )
                AttachmentActionSheetRow(
                    icon = Icons.Rounded.ContentCopy,
                    label = tr("复制文件名", "Copy filename"),
                    onClick = {
                        haptics.confirm()
                        fileMenuRef = null
                        copyToClipboard(context, target.resolvedName)
                        Toast.makeText(context, if (isZh) "已复制文件名" else "Filename copied", Toast.LENGTH_SHORT).show()
                    }
                )
                Spacer(Modifier.height(10.dp))
            }
        }
    }
}

@Composable
private fun AttachmentActionSheetRow(
    icon: ImageVector,
    label: String,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(48.dp)
            .clip(RoundedCornerShape(12.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = colors.textPrimary,
            modifier = Modifier.size(20.dp)
        )
        Spacer(Modifier.width(14.dp))
        Text(
            text = label,
            color = colors.textPrimary,
            fontSize = 15.sp,
            fontWeight = FontWeight.Medium
        )
    }
}

@Composable
private fun ImagePairPile(
    imageRefs: List<AttachmentRef>,
    agentId: String,
    entryId: String? = null,
    isUser: Boolean = false,
    isMediaOnlyEntry: Boolean = false,
    repository: ChatRepository,
    resolvedMap: MutableMap<Int, Pair<String, Map<String, String>>>,
    onOpenAt: (Int, String) -> Unit
) {
    val pair = imageRefs.take(2)
    val c0 = pair.getOrNull(0)?.caption?.trim().orEmpty()
    val c1 = pair.getOrNull(1)?.caption?.trim().orEmpty()
    val mergedCaption: Pair<String, String?>? = when {
        c0.isEmpty() && c1.isEmpty() -> null
        c0.isNotEmpty() && c1.isEmpty() -> c0 to (pair.getOrNull(0)?.sourceEntryId ?: entryId)
        c0.isEmpty() && c1.isNotEmpty() -> c1 to (pair.getOrNull(1)?.sourceEntryId ?: entryId)
        c0 == c1 -> c0 to (pair.getOrNull(0)?.sourceEntryId ?: entryId)
        else -> "1 · $c0\n2 · $c1" to (pair.getOrNull(0)?.sourceEntryId ?: entryId)
    }

    Column(
        horizontalAlignment = if (isUser) Alignment.End else Alignment.Start,
        verticalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        Row(
            modifier = Modifier.widthIn(max = 272.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            pair.forEachIndexed { idx, img ->
                AttachmentImageCard(
                    ref = img,
                    agentId = agentId,
                    repository = repository,
                    targetMaxPx = 360,
                    mediaTargetKey = mediaTargetKeyFor(img.sourceEntryId ?: entryId, img, idx),
                    isMediaOnlyEntry = isMediaOnlyEntry,
                    onResolved = { src, headers -> resolvedMap[idx] = src to headers },
                    onOpenImage = { resolvedSrc -> onOpenAt(idx, resolvedSrc) },
                    modifier = Modifier
                        .weight(1f)
                        .height(168.dp)
                )
            }
        }
        if (mergedCaption != null) {
            MediaCaptionBelowCard(
                text = mergedCaption.first,
                sourceEntryId = mergedCaption.second,
                targetKey = captionTargetKeyFor(mergedCaption.second, "pair"),
                isUser = isUser,
                maxWidthDp = 272.dp
            )
        }
    }
}

/**
 * Swipable fanned `ImageFanPile` for 3+ images (`200×280.dp`, `16/10.dp` step, `lean * slot * 5f` tilt,
 * `0.035f` scale step, `[1f, 0.93f, 0.87f]` opacity, live drag tracking `8.dp` / `52.dp`,
 * tappable `1 / N` counter pill -> `ImageStackGridScreen`).
 */
@Composable
private fun ImageFanPile(
    imageRefs: List<AttachmentRef>,
    agentId: String,
    entryId: String? = null,
    isUser: Boolean = false,
    isMediaOnlyEntry: Boolean = false,
    repository: ChatRepository,
    resolvedMap: MutableMap<Int, Pair<String, Map<String, String>>>,
    onOpenAt: (Int, String) -> Unit
) {
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val tableDragLock = LocalTableHorizontalDragLock.current
    val rowLongPressState = LocalRowLongPressActiveState.current
    val latestRowLongPressState by rememberUpdatedState(rowLongPressState)
    var frontIndex by remember(imageRefs) { mutableIntStateOf(0) }
    var leanSign by remember(imageRefs) { mutableFloatStateOf(1f) }
    val dragOffsetAnim = remember { Animatable(0f) }
    var showStackGrid by remember { mutableStateOf(false) }

    val turnActivationPx = with(density) { 8.dp.toPx() }
    val commitTravelPx = with(density) { 52.dp.toPx() }
    val layerOpacities = remember { floatArrayOf(1f, 0.93f, 0.87f) }

    DisposableEffect(Unit) {
        onDispose { tableDragLock?.value = false }
    }
    val safeFrontIdx = frontIndex.coerceIn(0, (imageRefs.size - 1).coerceAtLeast(0))
    val activeRef = imageRefs.getOrNull(safeFrontIdx)
    val activeCaption = activeRef?.caption?.trim()?.takeIf { it.isNotBlank() }

    Column(
        horizontalAlignment = if (isUser) Alignment.End else Alignment.Start
    ) {
    Box(
        modifier = Modifier
            .size(width = 248.dp, height = 292.dp)
            .holdBackSwipeWhileDragging()
            .pointerInput(imageRefs.size) {
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false)
                    var totalDx = 0f
                    var totalDy = 0f
                    var dragging = false
                    var detentFired = false
                    try {
                        while (true) {
                            val ev = awaitPointerEvent()
                            if (latestRowLongPressState?.active == true) break
                            val ch = ev.changes.firstOrNull { it.id == down.id } ?: break
                            if (!ch.pressed) {
                                if (dragging) ch.consume()
                                break
                            }
                            val dx = ch.position.x - ch.previousPosition.x
                            val dy = ch.position.y - ch.previousPosition.y
                            if (!dragging) {
                                totalDx += dx
                                totalDy += dy
                                if (abs(totalDy) > turnActivationPx && abs(totalDy) > abs(totalDx)) {
                                    break
                                }
                                if (abs(totalDx) >= turnActivationPx && abs(totalDx) > abs(totalDy) * 1.2f) {
                                    dragging = true
                                    tableDragLock?.value = true
                                    haptics.tick()
                                    ch.consume()
                                    val live = totalDx.coerceIn(-commitTravelPx * 1.6f, commitTravelPx * 1.6f)
                                    leanSign = if (live < 0f) -1f else 1f
                                    scope.launch { dragOffsetAnim.snapTo(live) }
                                }
                            } else {
                                ch.consume()
                                val next = (dragOffsetAnim.value + dx).coerceIn(-commitTravelPx * 1.6f, commitTravelPx * 1.6f)
                                if (abs(next) > 4f) leanSign = if (next < 0f) -1f else 1f
                                if (!detentFired && abs(next) >= commitTravelPx) {
                                    detentFired = true
                                    haptics.lightClick()
                                } else if (detentFired && abs(next) < commitTravelPx) {
                                    detentFired = false
                                }
                                scope.launch { dragOffsetAnim.snapTo(next) }
                            }
                        }
                        if (dragging) {
                            val finalDx = dragOffsetAnim.value
                            if (finalDx <= -commitTravelPx) {
                                haptics.tick()
                                frontIndex = (frontIndex + 1) % imageRefs.size
                            } else if (finalDx >= commitTravelPx) {
                                haptics.tick()
                                frontIndex = (frontIndex - 1 + imageRefs.size) % imageRefs.size
                            }
                            scope.launch {
                                dragOffsetAnim.animateTo(0f, spring(dampingRatio = 0.82f, stiffness = 380f))
                            }
                        }
                    } finally {
                        if (dragging) {
                            tableDragLock?.value = false
                        }
                    }
                }
            },
        contentAlignment = Alignment.CenterStart
    ) {
        val visibleLayers = minOf(3, imageRefs.size)
        val liveDrag = dragOffsetAnim.value
        val dragFrac = (abs(liveDrag) / commitTravelPx).coerceIn(0f, 1f)
        for (slot in (visibleLayers - 1) downTo 0) {
            val itemIdx = (frontIndex + slot) % imageRefs.size
            val ref = imageRefs[itemIdx]
            val baseX = (slot * 16).dp
            val baseY = (slot * 10).dp
            val baseScale = 1f - (slot * 0.035f)
            val baseOpacity = layerOpacities.getOrElse(slot) { 0.87f }
            val tiltDeg = leanSign * slot * 5f + if (slot == 0) (liveDrag / commitTravelPx) * 6f else 0f
            val cardScale = if (slot == 0) baseScale else baseScale + dragFrac * 0.025f
            val cardAlpha = if (slot == 0) (1f - dragFrac * 0.12f) else baseOpacity

            AttachmentImageCard(
                ref = ref,
                agentId = agentId,
                repository = repository,
                targetMaxPx = 480,
                mediaTargetKey = if (slot == 0) mediaTargetKeyFor(ref.sourceEntryId ?: entryId, ref, itemIdx) else null,
                isMediaOnlyEntry = isMediaOnlyEntry,
                onResolved = { src, headers -> resolvedMap[itemIdx] = src to headers },
                onOpenImage = { resolvedSrc -> onOpenAt(itemIdx, resolvedSrc) },
                modifier = Modifier
                    .zIndex((visibleLayers - slot).toFloat())
                    .offset(x = baseX, y = baseY)
                    .graphicsLayer {
                        if (slot == 0) translationX = liveDrag
                        rotationZ = tiltDeg
                        scaleX = cardScale
                        scaleY = cardScale
                        alpha = cardAlpha
                    }
                    .size(width = 200.dp, height = 280.dp)
            )
        }

        // Tappable 22.dp counter pill -> opens ImageStackGridScreen
        Surface(
            onClick = {
                haptics.tick()
                showStackGrid = true
            },
            shape = CircleShape,
            color = Color.Black.copy(alpha = 0.65f),
            modifier = Modifier
                .zIndex(10f)
                .align(Alignment.BottomStart)
                .padding(start = 10.dp, bottom = 18.dp)
                .height(22.dp)
        ) {
            Box(
                modifier = Modifier.padding(horizontal = 9.dp),
                contentAlignment = Alignment.Center
            ) {
                Text(
                    text = "${frontIndex + 1} / ${imageRefs.size}",
                    color = Color.White,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    style = TextStyle(fontFeatureSettings = "tnum")
                )
            }
        }
    }

    if (activeCaption != null) {
        Spacer(Modifier.height(14.dp))
        MediaCaptionBelowCard(
            text = activeCaption,
            sourceEntryId = activeRef?.sourceEntryId ?: entryId,
            targetKey = captionTargetKeyFor(activeRef?.sourceEntryId ?: entryId, "fan-$safeFrontIdx"),
            isUser = isUser,
            maxWidthDp = 248.dp
        )
    }
    }

    if (showStackGrid) {
        ImageStackGridScreen(
            imageRefs = imageRefs,
            agentId = agentId,
            repository = repository,
            resolvedMap = resolvedMap,
            onSelectIndex = { idx ->
                showStackGrid = false
                val src = resolvedMap[idx]?.first ?: imageRefs[idx].dataUrl.orEmpty()
                onOpenAt(idx, src)
            },
            onDismiss = { showStackGrid = false }
        )
    }
}

@Composable
private fun ImageStackGridScreen(
    imageRefs: List<AttachmentRef>,
    agentId: String,
    repository: ChatRepository,
    resolvedMap: MutableMap<Int, Pair<String, Map<String, String>>>,
    onSelectIndex: (Int) -> Unit,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)
    ) {
        BackHandler { onDismiss() }
        Surface(modifier = Modifier.fillMaxSize(), color = colors.bgPaper) {
            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .statusBarsPadding()
                    .navigationBarsPadding()
            ) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 8.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    IconButton(onClick = onDismiss) {
                        Icon(Icons.Rounded.Close, contentDescription = tr("关闭", "Close"), tint = colors.textPrimary)
                    }
                    Text(
                        text = tr("全部图片 (${imageRefs.size})", "All Photos (${imageRefs.size})"),
                        color = colors.textPrimary,
                        fontSize = 17.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.weight(1f)
                    )
                }
                HorizontalDivider(thickness = RokBotSize.divider, color = colors.borderSubtle)
                val hasAnyCaption = remember(imageRefs) {
                    imageRefs.any { !it.caption.isNullOrBlank() }
                }
                LazyVerticalGrid(
                    columns = GridCells.Fixed(3),
                    contentPadding = PaddingValues(10.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.fillMaxSize()
                ) {
                    itemsIndexed(imageRefs) { idx, ref ->
                        val cap = ref.caption?.trim()?.takeIf { it.isNotBlank() }
                        if (!hasAnyCaption) {
                            AttachmentImageCard(
                                ref = ref,
                                agentId = agentId,
                                repository = repository,
                                targetMaxPx = 320,
                                onResolved = { src, headers -> resolvedMap[idx] = src to headers },
                                onOpenImage = {
                                    haptics.tick()
                                    onSelectIndex(idx)
                                },
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .aspectRatio(1f)
                            )
                        } else {
                            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                AttachmentImageCard(
                                    ref = ref,
                                    agentId = agentId,
                                    repository = repository,
                                    targetMaxPx = 320,
                                    onResolved = { src, headers -> resolvedMap[idx] = src to headers },
                                    onOpenImage = {
                                        haptics.tick()
                                        onSelectIndex(idx)
                                    },
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .aspectRatio(1f)
                                )
                                if (cap != null) {
                                    Text(
                                        text = cap,
                                        color = colors.textSecondary,
                                        fontSize = 11.5.sp,
                                        lineHeight = 15.sp,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.padding(horizontal = 2.dp)
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

/**
 * Cleanroom `FileAttachmentCardView`:
 * - `24.dp` radius, `0.5.dp` fine ring (`0.12` alpha)
 * - `44.dp` `FileKindIcon` tile
 * - Base filename (strip extension + middle ellipsis)
 * - Non-monospace `<TYPE> · <size>`
 * - NO trailing `OpenInNew` icon
 * - `0.70f` press opacity, long-press Share
 */
@Composable
fun FileAttachmentCardView(
    ref: AttachmentRef,
    onClick: () -> Unit,
    onLongPressShare: () -> Unit,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()

    val fullName = ref.resolvedName
    val baseName = remember(fullName) {
        val dot = fullName.lastIndexOf('.')
        if (dot > 0) fullName.substring(0, dot) else fullName
    }
    val extLabel = remember(fullName, ref.resolvedMime) {
        val ext = fullName.substringAfterLast('.', "").uppercase()
        if (ext.isNotBlank() && ext.length <= 6) ext
        else classifyFileKind(fullName, ref.resolvedMime).badge
    }
    val sizeLabel = ref.resolvedSizeBytes?.takeIf { it > 0L }?.let(::formatAttachmentBytes)
    val metaLine = listOfNotNull(extLabel, sizeLabel).joinToString(" · ")

    val fileCardShape = RoundedCornerShape(20.dp)
    Surface(
        shape = fileCardShape,
        color = colors.bgCard,
        border = BorderStroke(RokBotSize.border, colors.borderSubtle),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = modifier
            .fillMaxWidth()
            .alpha(if (pressed) 0.70f else 1f)
            .clip(fileCardShape)
            .combinedClickable(
                interactionSource = interaction,
                indication = LocalIndication.current,
                onClick = onClick,
                onLongClick = onLongPressShare
            )
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            FileKindIcon(
                fileName = fullName,
                mimeType = ref.resolvedMime,
                size = 44.dp
            )
            Spacer(Modifier.width(12.dp))
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = baseName,
                    color = colors.textPrimary,
                    fontSize = 14.5.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.MiddleEllipsis
                )
                Text(
                    text = metaLine,
                    color = colors.textMuted,
                    fontSize = 12.sp,
                    fontFamily = FontFamily.Default,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
    }
}

private val resolvedImageSourceCache = object : LruCache<String, Pair<String, Map<String, String>>>(256) {}
private val imageStreamUnsupportedHosts: MutableSet<String> =
    java.util.Collections.synchronizedSet(mutableSetOf<String>())

private val ATT_IMG_CACHE_EXTENSIONS = listOf("png", "jpg", "webp", "gif", "avif", "bmp")

internal fun markImageStreamUnsupported(repository: ChatRepository) {
    val hostKey = repository.api.currentGatewayUrl()?.trimEnd('/').orEmpty()
    if (hostKey.isNotEmpty()) {
        imageStreamUnsupportedHosts.add(hostKey)
    }
}

internal fun evictResolvedAttachmentImageSource(agentId: String, ref: AttachmentRef, hostKey: String = "default") {
    val p = ref.resolvedPath?.takeIf { it.isNotBlank() } ?: return
    resolvedImageSourceCache.remove("$hostKey|$agentId|$p")
    resolvedImageSourceCache.remove("$agentId|$p")
}

internal fun makeAttachmentLightboxKey(
    entryId: String?,
    ref: AttachmentRef,
    indexInMessage: Int
): String = "${entryId.orEmpty()}|${ref.resolvedPath.orEmpty()}|${ref.resolvedName}|$indexInMessage"

private fun findCachedDiskImageUri(context: Context, cacheKey: String): String? {
    val dir = File(context.cacheDir, "att_img_cache")
    if (!dir.exists() || !dir.isDirectory) return null
    val prefix = cacheKey.hashCode().toUInt().toString(16)
    for (ext in ATT_IMG_CACHE_EXTENSIONS) {
        val file = File(dir, "$prefix.$ext")
        if (file.exists() && file.isFile && file.canRead() && file.length() > 0L) {
            return Uri.fromFile(file).toString()
        }
    }
    return null
}

internal fun peekResolvedAttachmentImageSourceMemoryOnly(
    ref: AttachmentRef,
    agentId: String,
    hostKey: String = "default"
): Pair<String, Map<String, String>>? {
    ref.dataUrl?.takeIf { it.isNotBlank() }?.let { return it to emptyMap() }
    val p = ref.resolvedPath?.takeIf { it.isNotBlank() } ?: return null
    val cacheKey = "$hostKey|$agentId|$p"
    resolvedImageSourceCache.get(cacheKey)?.let { hit ->
        if (isDirectlyLoadableMediaSource(hit.first)) {
            return hit
        }
        resolvedImageSourceCache.remove(cacheKey)
    }
    return null
}

internal fun peekResolvedAttachmentImageSource(
    ref: AttachmentRef,
    agentId: String,
    context: Context? = null,
    hostKey: String = "default",
    variant: String = "full"
): Pair<String, Map<String, String>>? {
    ref.dataUrl?.takeIf { it.isNotBlank() }?.let { return it to emptyMap() }
    val p = ref.resolvedPath?.takeIf { it.isNotBlank() } ?: return null
    val cacheKey = "$hostKey|$agentId|$p"
    resolvedImageSourceCache.get(cacheKey)?.let { hit ->
        if (isDirectlyLoadableMediaSource(hit.first)) {
            return hit
        }
        resolvedImageSourceCache.remove(cacheKey)
    }
    if (p.startsWith("data:", true) || p.startsWith("content:", true) || isExistingLocalFileUri(p)) {
        val result: Pair<String, Map<String, String>> = p to emptyMap()
        resolvedImageSourceCache.put(cacheKey, result)
        return result
    }
    if (p.startsWith("/") && isDirectlyLoadableMediaSource(p)) {
        val result: Pair<String, Map<String, String>> = p to emptyMap()
        resolvedImageSourceCache.put(cacheKey, result)
        return result
    }
    if (context != null) {
        val stableKey = MediaDiskCache.stableMediaCacheKey(hostKey, agentId, p, variant)
        MediaDiskCache.peekImageFile(context, stableKey)?.let { persisted ->
            val result: Pair<String, Map<String, String>> = Uri.fromFile(persisted).toString() to emptyMap()
            resolvedImageSourceCache.put(cacheKey, result)
            return result
        }
        if (variant != "full") {
            val fullKey = MediaDiskCache.stableMediaCacheKey(hostKey, agentId, p, "full")
            MediaDiskCache.peekImageFile(context, fullKey)?.let { persisted ->
                val result: Pair<String, Map<String, String>> = Uri.fromFile(persisted).toString() to emptyMap()
                resolvedImageSourceCache.put(cacheKey, result)
                return result
            }
        }
        findCachedDiskImageUri(context, cacheKey)?.let { diskUri ->
            val result: Pair<String, Map<String, String>> = diskUri to emptyMap()
            resolvedImageSourceCache.put(cacheKey, result)
            return result
        }
    }
    return null
}

internal fun stripFileSchemePath(raw: String): String {
    val trimmed = raw.trim()
    if (!trimmed.startsWith("file:", ignoreCase = true)) return trimmed
    val withoutScheme = when {
        trimmed.startsWith("file://localhost/", ignoreCase = true) -> trimmed.substring("file://localhost".length)
        trimmed.startsWith("file://", ignoreCase = true) -> trimmed.substring("file://".length)
        else -> trimmed.substring("file:".length)
    }
    return runCatching {
        java.net.URLDecoder.decode(withoutScheme.replace("+", "%2B"), "UTF-8")
    }.getOrDefault(withoutScheme)
}

internal fun isExistingLocalFileUri(raw: String): Boolean {
    val trimmed = raw.trim()
    if (!trimmed.startsWith("file:", ignoreCase = true)) return false
    val decodedPath = stripFileSchemePath(trimmed)
    if (decodedPath.isBlank()) return false
    return runCatching {
        val f = File(decodedPath)
        f.exists() && f.isFile && f.canRead()
    }.getOrDefault(false)
}

private suspend fun persistDataUrlOrBytesToCache(
    context: Context?,
    cacheKey: String,
    dataUrl: String? = null,
    rawBytes: ByteArray? = null,
    mimeHint: String? = null,
    stableDiskKey: String? = null
): Pair<String, Map<String, String>>? = withContext(Dispatchers.IO) {
    val bytes: ByteArray
    val mime: String
    when {
        rawBytes != null && rawBytes.isNotEmpty() -> {
            bytes = rawBytes
            mime = mimeHint?.takeIf { it.isNotBlank() } ?: "image/png"
        }
        !dataUrl.isNullOrBlank() && dataUrl.contains("base64,") -> {
            mime = dataUrl.substringAfter("data:").substringBefore(";").ifBlank { mimeHint ?: "image/png" }
            val b64 = dataUrl.substringAfter("base64,").replace(Regex("\\s+"), "")
            bytes = runCatching { Base64.decode(b64, Base64.DEFAULT) }.getOrNull()?.takeIf { it.isNotEmpty() }
                ?: return@withContext dataUrl to emptyMap()
        }
        !dataUrl.isNullOrBlank() -> return@withContext dataUrl to emptyMap()
        else -> return@withContext null
    }
    if (context != null) {
        if (!stableDiskKey.isNullOrBlank()) {
            MediaDiskCache.putImageBytes(context, stableDiskKey, bytes, mime)?.let { file ->
                return@withContext Uri.fromFile(file).toString() to emptyMap()
            }
        }
        val ext = MediaDiskCache.extForMime(mime)
        val written = runCatching {
            val dir = File(context.cacheDir, "att_img_cache").apply { mkdirs() }
            val file = File(dir, "${cacheKey.hashCode().toUInt().toString(16)}.$ext")
            FileOutputStream(file).use { it.write(bytes) }
            Uri.fromFile(file).toString()
        }.getOrNull()
        if (!written.isNullOrBlank()) {
            return@withContext written to emptyMap()
        }
    }
    if (!dataUrl.isNullOrBlank()) {
        dataUrl to emptyMap()
    } else {
        "data:$mime;base64,${Base64.encodeToString(bytes, Base64.NO_WRAP)}" to emptyMap()
    }
}

internal suspend fun resolveAttachmentImageSource(
    ref: AttachmentRef,
    agentId: String,
    repository: ChatRepository,
    forceRpcFallback: Boolean = false,
    context: Context? = null,
    maxWidth: Int? = null,
    skipPeek: Boolean = false
): Pair<String, Map<String, String>>? {
    ref.dataUrl?.takeIf { it.isNotBlank() }?.let { return it to emptyMap() }
    val p = ref.resolvedPath?.takeIf { it.isNotBlank() } ?: return null
    val hostKey = repository.api.currentHostStorageKey()
    val cacheKey = "$hostKey|$agentId|$p"
    val variant = if (maxWidth != null && maxWidth >= 128) "w$maxWidth" else "full"
    val stableDiskKey = MediaDiskCache.stableMediaCacheKey(hostKey, agentId, p, variant)
    if (!forceRpcFallback && !skipPeek) {
        withContext(Dispatchers.IO) {
            peekResolvedAttachmentImageSource(ref, agentId, context, hostKey, variant)
        }?.let { return it }
    }

    if (p.startsWith("data:", true) || p.startsWith("content:", true)) {
        val result: Pair<String, Map<String, String>> = p to emptyMap()
        resolvedImageSourceCache.put(cacheKey, result)
        return result
    }
    if (isExistingLocalFileUri(p)) {
        val result: Pair<String, Map<String, String>> = p to emptyMap()
        resolvedImageSourceCache.put(cacheKey, result)
        return result
    }
    if (p.startsWith("http://", true) || p.startsWith("https://", true)) {
        val spec = runCatching { repository.api.attachmentStreamSpec(agentId, p, maxWidth = maxWidth) }.getOrNull()
        val result: Pair<String, Map<String, String>> = if (spec != null && spec.url.isNotBlank()) {
            spec.url to spec.headers
        } else {
            p to emptyMap()
        }
        resolvedImageSourceCache.put(cacheKey, result)
        return result
    }

    val strippedPath = stripFileSchemePath(p)
    val gwKey = repository.api.currentGatewayUrl()?.trimEnd('/').orEmpty()

    // Prefer direct binary HTTP stream on Hosts that support image streaming (new host-native & upgraded legacy Host).
    if (!forceRpcFallback && (gwKey.isEmpty() || gwKey !in imageStreamUnsupportedHosts)) {
        val spec = runCatching {
            repository.api.attachmentStreamSpec(agentId, strippedPath, maxWidth = maxWidth)
        }.getOrNull()
        if (spec != null && spec.url.isNotBlank()) {
            val result: Pair<String, Map<String, String>> = spec.url to spec.headers
            resolvedImageSourceCache.put(cacheKey, result)
            return result
        }
    }

    val rpcCandidates = buildList {
        add(p)
        if (p.startsWith("file:", true) && strippedPath.isNotBlank() && strippedPath != p) {
            add(strippedPath)
        } else if (!p.startsWith("file:", true) && p.startsWith("/")) {
            add("file://$p")
        }
    }
    for (candidate in rpcCandidates) {
        val dataUrl = runCatching { repository.api.readAttachmentImage(candidate) }.getOrNull()
        if (!dataUrl.isNullOrBlank()) {
            val persisted = persistDataUrlOrBytesToCache(
                context = context,
                cacheKey = cacheKey,
                dataUrl = dataUrl,
                mimeHint = ref.resolvedMime,
                stableDiskKey = MediaDiskCache.stableMediaCacheKey(hostKey, agentId, p, "full")
            )
            if (persisted != null) {
                resolvedImageSourceCache.put(cacheKey, persisted)
                return persisted
            }
        }
    }
    if (p.startsWith("file:", true)) {
        val connectDataUrl = runCatching { repository.api.readConnectAttachment(p) }.getOrNull()
        if (!connectDataUrl.isNullOrBlank()) {
            val persisted = persistDataUrlOrBytesToCache(
                context = context,
                cacheKey = cacheKey,
                dataUrl = connectDataUrl,
                mimeHint = ref.resolvedMime,
                stableDiskKey = MediaDiskCache.stableMediaCacheKey(hostKey, agentId, p, "full")
            )
            if (persisted != null) {
                resolvedImageSourceCache.put(cacheKey, persisted)
                return persisted
            }
        }
    }
    val byteCandidates = if (strippedPath != p && strippedPath.isNotBlank()) listOf(strippedPath, p) else listOf(p)
    for (candidate in byteCandidates) {
        val fetched = runCatching { repository.api.readAttachmentBytes(agentId, candidate) }.getOrNull()
        if (fetched != null && fetched.first.isNotEmpty()) {
            val persisted = persistDataUrlOrBytesToCache(
                context = context,
                cacheKey = cacheKey,
                rawBytes = fetched.first,
                mimeHint = fetched.second.ifBlank { ref.resolvedMime },
                stableDiskKey = stableDiskKey
            )
            if (persisted != null) {
                resolvedImageSourceCache.put(cacheKey, persisted)
                return persisted
            }
        }
    }
    return null
}

internal const val FAST_SCROLL_NETWORK_SETTLE_MS = 120L

/**
 * O(1) 64-bit FNV-1a fingerprint sampling length + head/middle/tail windows so large
 * Base64 `data:` strings never trigger O(N) `hashCode()` scans on the main thread.
 */
internal fun fastStringFingerprint(raw: String): Long {
    val len = raw.length
    var h = -3750763034362895579L // 0xcbf29ce484222325UL
    val prime = 1099511628211L // 0x100000001b3UL
    fun mix(ch: Int) {
        h = (h xor ch.toLong()) * prime
    }
    mix(len)
    if (len <= 192) {
        for (i in 0 until len) mix(raw[i].code)
    } else {
        for (i in 0 until 64) mix(raw[i].code)
        val midStart = (len - 64) ushr 1
        for (i in midStart until midStart + 64) mix(raw[i].code)
        for (i in (len - 64) until len) mix(raw[i].code)
    }
    return h
}

internal fun shouldDeferMediaNetworkFetch(hasLocalHit: Boolean, isScrolling: Boolean): Boolean =
    !hasLocalHit && isScrolling

/**
 * Shared non-Snapshot scroll-activity bus backed by a single [MutableStateFlow] so dozens of
 * visible rows, inline favicons, images, and cards can wait for scroll settle without registering
 * dozens of per-item `snapshotFlow` global apply observers.
 */
@Stable
class ChatScrollSignal(initialScrolling: Boolean = false) {
    private val _isScrolling = MutableStateFlow(initialScrolling)
    val isScrollingFlow: StateFlow<Boolean> = _isScrolling.asStateFlow()
    val isScrolling: Boolean get() = _isScrolling.value

    fun setScrolling(value: Boolean) {
        if (_isScrolling.value != value) {
            _isScrolling.value = value
        }
    }
}

val LocalChatScrollSignal = staticCompositionLocalOf { ChatScrollSignal() }

internal suspend fun awaitChatScrollSettled(
    scrollSignal: ChatScrollSignal,
    settleMs: Long = FAST_SCROLL_NETWORK_SETTLE_MS
) {
    while (true) {
        if (scrollSignal.isScrolling) {
            scrollSignal.isScrollingFlow.first { !it }
        }
        delay(settleMs)
        if (!scrollSignal.isScrolling) return
    }
}

internal suspend fun awaitChatScrollSettled(
    scrollingState: State<Boolean>,
    settleMs: Long = FAST_SCROLL_NETWORK_SETTLE_MS
) {
    while (true) {
        if (Snapshot.withoutReadObservation { scrollingState.value }) {
            snapshotFlow { scrollingState.value }.first { !it }
        }
        delay(settleMs)
        if (!Snapshot.withoutReadObservation { scrollingState.value }) return
    }
}

val LocalChatListScrollingState = compositionLocalOf<State<Boolean>> { mutableStateOf(false) }

/**
 * Warms resolved disk paths, intrinsic aspect ratios (bounds-only, zero pixel decode), and
 * Coil MemoryCache entries for already-cached chat images so the first upward scroll hits
 * memory immediately without disk/decode/upload spikes.
 */
internal suspend fun prewarmAttachmentImages(
    context: Context,
    agentId: String,
    hostKey: String,
    items: List<NormalizedChatItem>,
    maxImages: Int = 16,
    targetPx: Int = 540
) = withContext(Dispatchers.IO) {
    val imageLoader = coil3.SingletonImageLoader.get(context)
    val memCache = imageLoader.memoryCache
    val enqueued = ArrayList<coil3.request.Disposable>()
    var warmed = 0
    try {
        for (i in items.indices.reversed()) {
            ensureActive()
            if (warmed >= maxImages) break
            val item = items[i]
            val refs = when (item) {
                is NormalizedChatItem.MessageBubble -> item.attachments
                is NormalizedChatItem.UserAttachmentTile -> item.attachments.ifEmpty {
                    listOf(
                        AttachmentRef(
                            path = item.filePath,
                            fileName = item.fileName,
                            mimeType = item.mimeType,
                            width = item.width,
                            height = item.height
                        )
                    )
                }
                else -> emptyList()
            }
            for (ref in refs) {
                ensureActive()
                if (warmed >= maxImages) break
                if (!isImageAttachment(ref)) continue
                val hit = peekResolvedAttachmentImageSource(ref, agentId, context, hostKey, "w720") ?: continue
                val rawPathKey = ref.dataUrl?.let { "data:${it.length}:${fastStringFingerprint(it)}" }
                    ?: "$hostKey|$agentId|${ref.resolvedPath.orEmpty()}"
                val stableThumbKey = ref.resolvedPath?.takeIf { it.isNotBlank() }?.let {
                    MediaDiskCache.stableMediaCacheKey(hostKey, agentId, it, "w720")
                } ?: rawPathKey
                val aspectKey = ref.resolvedPath?.takeIf { it.isNotBlank() }?.let { "$hostKey|$agentId|$it" }
                    ?: ref.dataUrl?.let { "data:${it.length}:${fastStringFingerprint(it)}" }
                if (aspectKey != null && peekCachedImageAspectRatio(aspectKey) == null) {
                    val src = hit.first
                    if (src.startsWith("file:", ignoreCase = true) || src.startsWith("/")) {
                        val filePath = stripFileSchemePath(src)
                        val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                        runCatching { BitmapFactory.decodeFile(filePath, opts) }
                        if (opts.outWidth > 0 && opts.outHeight > 0) {
                            putCachedImageAspectRatio(aspectKey, opts.outWidth.toFloat() / opts.outHeight.toFloat())
                        }
                    }
                }
                val coilMemKey = "att_img:$stableThumbKey"
                val src = hit.first
                val isLocalCached = src.startsWith("file:", ignoreCase = true) ||
                    src.startsWith("content:", ignoreCase = true) ||
                    src.startsWith("data:", ignoreCase = true) ||
                    src.startsWith("/")
                if (isLocalCached && memCache?.get(coil3.memory.MemoryCache.Key(coilMemKey)) == null) {
                    val req = ImageRequest.Builder(context)
                        .data(src)
                        .size(targetPx, targetPx)
                        .precision(coil3.size.Precision.INEXACT)
                        .memoryCacheKey(coilMemKey)
                        .diskCacheKey(coilMemKey)
                        .build()
                    runCatching { imageLoader.enqueue(req) }.getOrNull()?.let { enqueued.add(it) }
                }
                warmed++
            }
        }
    } catch (ce: kotlinx.coroutines.CancellationException) {
        enqueued.forEach { runCatching { it.dispose() } }
        throw ce
    }
}

@Composable
private fun AttachmentImageCard(
    ref: AttachmentRef,
    agentId: String,
    repository: ChatRepository,
    targetMaxPx: Int = 540,
    mediaTargetKey: String? = null,
    isMediaOnlyEntry: Boolean = false,
    onResolved: (String, Map<String, String>) -> Unit = { _, _ -> },
    onIntrinsicAspectRatio: ((Float) -> Unit)? = null,
    onOpenImage: (String) -> Unit,
    modifier: Modifier = Modifier
) {
    val context = LocalContext.current
    val haptics = rememberRokBotHaptics()
    val scrollSignal = LocalChatScrollSignal.current
    val mediaRegistry = LocalMediaTargetRegistry.current
    val liftedMediaKey = LocalLiftedMediaKey.current
    val rowLongPressState = LocalRowLongPressActiveState.current
    if (mediaTargetKey != null && mediaRegistry != null) {
        DisposableEffect(mediaTargetKey, mediaRegistry) {
            onDispose { mediaRegistry.remove(mediaTargetKey) }
        }
    }
    val hostStorageKey = remember(repository) { repository.api.currentHostStorageKey() }
    val rawPathKey = remember(hostStorageKey, agentId, ref.resolvedPath, ref.dataUrl) {
        ref.dataUrl?.let { "data:${it.length}:${fastStringFingerprint(it)}" } ?: "$hostStorageKey|$agentId|${ref.resolvedPath.orEmpty()}"
    }
    val stableThumbKey = remember(hostStorageKey, agentId, ref.resolvedPath, ref.dataUrl) {
        ref.resolvedPath?.takeIf { it.isNotBlank() }?.let {
            MediaDiskCache.stableMediaCacheKey(hostId = hostStorageKey, agentId = agentId, path = it, variant = "w720")
        } ?: rawPathKey
    }
    val preResolved = remember(rawPathKey, hostStorageKey) {
        peekResolvedAttachmentImageSourceMemoryOnly(ref, agentId, hostStorageKey)
    }
    var resolvedSource by remember(rawPathKey) { mutableStateOf(preResolved?.first) }
    var streamHeaders by remember(rawPathKey) { mutableStateOf(preResolved?.second ?: emptyMap()) }
    var resolveDone by remember(rawPathKey) { mutableStateOf(preResolved != null) }
    var imageDecodeError by remember(rawPathKey) { mutableStateOf(false) }
    var triedRpcFallback by remember(rawPathKey) { mutableStateOf(false) }
    var retryNonce by remember { mutableIntStateOf(0) }

    LaunchedEffect(rawPathKey, triedRpcFallback, retryNonce) {
        imageDecodeError = false
        if (resolvedSource == null || retryNonce > 0) {
            if (retryNonce == 0 && scrollSignal.isScrolling) {
                awaitChatScrollSettled(scrollSignal, settleMs = FAST_SCROLL_NETWORK_SETTLE_MS)
            }
            if (retryNonce == 0 && !triedRpcFallback) {
                val diskHit = withContext(Dispatchers.IO) {
                    peekResolvedAttachmentImageSource(ref, agentId, context, hostStorageKey, "w720")
                }
                if (diskHit != null) {
                    resolvedSource = diskHit.first
                    streamHeaders = diskHit.second
                    resolveDone = true
                    onResolved(diskHit.first, diskHit.second)
                    return@LaunchedEffect
                }
            }
            if (retryNonce > 0) {
                ref.resolvedPath?.let { resolvedImageSourceCache.remove("$hostStorageKey|$agentId|$it") }
            }
            resolveDone = false
            val res = resolveAttachmentImageSource(
                ref = ref,
                agentId = agentId,
                repository = repository,
                forceRpcFallback = triedRpcFallback,
                context = context,
                maxWidth = 720,
                skipPeek = (retryNonce == 0 && !triedRpcFallback)
            )
            resolvedSource = res?.first
            streamHeaders = res?.second ?: emptyMap()
            resolveDone = true
        }
        resolvedSource?.let { onResolved(it, streamHeaders) }
    }

    val cacheSuffix = if (triedRpcFallback) ":rpc" else ""
    val coilMemKey = "att_img:$stableThumbKey$cacheSuffix"
    val hasCoilMemoryHit = remember(coilMemKey, context) {
        coil3.SingletonImageLoader.get(context).memoryCache
            ?.get(coil3.memory.MemoryCache.Key(coilMemKey)) != null
    }
    var decodeGateOpen by remember(rawPathKey, resolvedSource, hasCoilMemoryHit) {
        mutableStateOf(hasCoilMemoryHit || !scrollSignal.isScrolling)
    }
    LaunchedEffect(rawPathKey, resolvedSource, hasCoilMemoryHit) {
        if (!decodeGateOpen) {
            awaitChatScrollSettled(scrollSignal, settleMs = FAST_SCROLL_NETWORK_SETTLE_MS)
            decodeGateOpen = true
        }
    }

    val model = remember(resolvedSource, streamHeaders, coilMemKey, targetMaxPx, decodeGateOpen) {
        if (!decodeGateOpen) return@remember null
        val src = resolvedSource ?: return@remember null
        val builder = ImageRequest.Builder(context)
            .data(src)
            .size(targetMaxPx, targetMaxPx)
            .precision(coil3.size.Precision.INEXACT)
            .memoryCacheKey(coilMemKey)
            .diskCacheKey(coilMemKey)
        if (streamHeaders.isNotEmpty() && src.startsWith("http", true)) {
            val nh = NetworkHeaders.Builder().apply {
                streamHeaders.forEach { (k, v) -> set(k, v) }
            }.build()
            builder.httpHeaders(nh)
        }
        builder.build()
    }

    val colors = RokBotPalette
    val imageShape = AttachmentImageShape
    val unavailable = (resolveDone && resolvedSource == null) || imageDecodeError
    var imageLoaded by remember(model) { mutableStateOf(false) }

    Box(
        modifier = modifier
            .then(
                if (mediaTargetKey != null && mediaRegistry != null) {
                    Modifier.onPlaced { coords ->
                        mediaRegistry[mediaTargetKey] = RegisteredMediaTarget(
                            key = mediaTargetKey,
                            ref = ref,
                            coords = coords,
                            isMediaOnlyEntry = isMediaOnlyEntry
                        )
                    }
                } else {
                    Modifier
                }
            )
            .then(
                if (mediaTargetKey != null && liftedMediaKey == mediaTargetKey) {
                    Modifier.graphicsLayer { alpha = 0f }
                } else {
                    Modifier
                }
            )
            .clip(imageShape)
            .background(colors.bgSurface2)
            .mediaTapWithoutConsumingDown(
                enabled = resolvedSource != null || unavailable,
                rowLongPressState = rowLongPressState
            ) {
                if (unavailable) {
                    haptics.tick()
                    triedRpcFallback = false
                    retryNonce++
                } else {
                    resolvedSource?.let(onOpenImage)
                }
            },
        contentAlignment = Alignment.Center
    ) {
        when {
            unavailable -> {
                Column(
                    modifier = Modifier.padding(12.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.BrokenImage,
                        contentDescription = null,
                        tint = colors.textMuted,
                        modifier = Modifier.size(24.dp)
                    )
                    Text(
                        text = tr("图片无法加载", "Media unavailable"),
                        color = colors.textMuted,
                        fontSize = 11.5.sp
                    )
                    Text(
                        text = tr("点按重试", "Tap to retry"),
                        color = colors.blueAccent,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium
                    )
                }
            }
            model != null -> {
                if (!imageLoaded) {
                    Box(modifier = Modifier.fillMaxSize().background(colors.bgSurface2))
                }
                AsyncImage(
                    model = model,
                    contentDescription = ref.resolvedName,
                    contentScale = ContentScale.Crop,
                    onSuccess = { state ->
                        imageLoaded = true
                        val w = state.result.image.width
                        val h = state.result.image.height
                        if (w > 0 && h > 0) {
                            onIntrinsicAspectRatio?.invoke(w.toFloat() / h.toFloat())
                        }
                    },
                    onError = {
                        val failedSrc = resolvedSource.orEmpty()
                        val isStreamEndpoint = failedSrc.contains("/local/attachments/stream")
                        if (!triedRpcFallback && isStreamEndpoint) {
                            val hostKey = repository.api.currentGatewayUrl()?.trimEnd('/').orEmpty()
                            if (hostKey.isNotEmpty()) {
                                imageStreamUnsupportedHosts.add(hostKey)
                            }
                            ref.resolvedPath?.let { resolvedImageSourceCache.remove("$hostStorageKey|$agentId|$it") }
                            resolvedSource = null
                            streamHeaders = emptyMap()
                            resolveDone = false
                            triedRpcFallback = true
                        } else {
                            imageDecodeError = true
                        }
                    },
                    modifier = Modifier.fillMaxSize()
                )
            }
            else -> {
                Box(modifier = Modifier.fillMaxSize().background(colors.bgSurface2))
            }
        }
    }
}

@androidx.annotation.OptIn(UnstableApi::class)
internal class OriginScopedOkHttpDataSource(
    private val callFactory: OkHttpClient,
    private val defaultRequestProperties: HttpDataSource.RequestProperties? = null
) : BaseDataSource(/* isNetwork = */ true), HttpDataSource {

    class Factory(
        private val callFactory: OkHttpClient
    ) : HttpDataSource.Factory {
        private val defaultRequestProperties = HttpDataSource.RequestProperties()

        override fun setDefaultRequestProperties(properties: MutableMap<String, String>): HttpDataSource.Factory {
            defaultRequestProperties.clearAndSet(properties)
            return this
        }

        override fun createDataSource(): HttpDataSource =
            OriginScopedOkHttpDataSource(callFactory, defaultRequestProperties)
    }

    private val requestProperties = HttpDataSource.RequestProperties()
    private var dataSpec: DataSpec? = null
    private var response: Response? = null
    private var responseStream: InputStream? = null
    private var opened = false
    private var bytesToRead = C.LENGTH_UNSET.toLong()
    private var bytesRead = 0L

    override fun getUri(): Uri? = response?.request?.url?.toString()?.let(Uri::parse) ?: dataSpec?.uri

    override fun getResponseCode(): Int = response?.code ?: -1

    override fun getResponseHeaders(): Map<String, List<String>> =
        response?.headers?.toMultimap() ?: Collections.emptyMap()

    override fun setRequestProperty(name: String, value: String) {
        requestProperties.set(name, value)
    }

    override fun clearRequestProperty(name: String) {
        requestProperties.remove(name)
    }

    override fun clearAllRequestProperties() {
        requestProperties.clear()
    }

    override fun open(dataSpec: DataSpec): Long {
        this.dataSpec = dataSpec
        bytesRead = 0L
        bytesToRead = C.LENGTH_UNSET.toLong()
        transferInitializing(dataSpec)

        val request = buildRequest(dataSpec)
        val executed: Response
        try {
            executed = callFactory.newCall(request).execute()
        } catch (e: IOException) {
            throw HttpDataSource.HttpDataSourceException.createForIOException(
                e,
                dataSpec,
                HttpDataSource.HttpDataSourceException.TYPE_OPEN
            )
        }
        response = executed
        val body = executed.body
        if (!executed.isSuccessful) {
            val headersMap = executed.headers.toMultimap()
            val errorBytes = runCatching { body?.bytes() }.getOrNull() ?: ByteArray(0)
            closeConnectionQuietly()
            throw HttpDataSource.InvalidResponseCodeException(
                executed.code,
                executed.message,
                null,
                headersMap,
                dataSpec,
                errorBytes
            )
        }

        val stream = body?.byteStream() ?: run {
            closeConnectionQuietly()
            throw HttpDataSource.HttpDataSourceException(
                "Empty HTTP response body",
                dataSpec,
                PlaybackException.ERROR_CODE_IO_UNSPECIFIED,
                HttpDataSource.HttpDataSourceException.TYPE_OPEN
            )
        }
        responseStream = stream

        val contentLength = body.contentLength()
        if (executed.code == 200 && dataSpec.position > 0L) {
            try {
                skipFully(stream, dataSpec.position)
            } catch (e: IOException) {
                closeConnectionQuietly()
                throw HttpDataSource.HttpDataSourceException.createForIOException(
                    e,
                    dataSpec,
                    HttpDataSource.HttpDataSourceException.TYPE_OPEN
                )
            }
        }

        bytesToRead = when {
            dataSpec.length != C.LENGTH_UNSET.toLong() -> dataSpec.length
            contentLength != -1L && executed.code == 200 && dataSpec.position > 0L ->
                (contentLength - dataSpec.position).coerceAtLeast(0L)
            contentLength != -1L -> contentLength
            else -> C.LENGTH_UNSET.toLong()
        }

        opened = true
        transferStarted(dataSpec)
        return bytesToRead
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        val stream = responseStream ?: return C.RESULT_END_OF_INPUT
        if (bytesToRead != C.LENGTH_UNSET.toLong()) {
            val remaining = bytesToRead - bytesRead
            if (remaining <= 0L) return C.RESULT_END_OF_INPUT
            val boundedLen = min(length.toLong(), remaining).toInt()
            return readInternal(stream, buffer, offset, boundedLen)
        }
        return readInternal(stream, buffer, offset, length)
    }

    private fun readInternal(stream: InputStream, buffer: ByteArray, offset: Int, length: Int): Int {
        val read = try {
            stream.read(buffer, offset, length)
        } catch (e: IOException) {
            val spec = dataSpec ?: DataSpec(Uri.EMPTY)
            throw HttpDataSource.HttpDataSourceException.createForIOException(
                e,
                spec,
                HttpDataSource.HttpDataSourceException.TYPE_READ
            )
        }
        if (read == -1) return C.RESULT_END_OF_INPUT
        bytesRead += read
        bytesTransferred(read)
        return read
    }

    override fun close() {
        try {
            closeConnectionQuietly()
        } finally {
            if (opened) {
                opened = false
                transferEnded()
            }
            dataSpec = null
        }
    }

    private fun closeConnectionQuietly() {
        runCatching { responseStream?.close() }
        responseStream = null
        runCatching { response?.close() }
        response = null
    }

    private fun buildRequest(dataSpec: DataSpec): Request {
        val builder = Request.Builder().url(dataSpec.uri.toString())
        val headers = LinkedHashMap<String, String>()
        defaultRequestProperties?.snapshot?.let { headers.putAll(it) }
        headers.putAll(requestProperties.snapshot)
        headers.putAll(dataSpec.httpRequestHeaders)

        val hasRangeHeader = headers.keys.any { it.equals("Range", ignoreCase = true) }
        if (!hasRangeHeader && (dataSpec.position > 0L || dataSpec.length != C.LENGTH_UNSET.toLong())) {
            val rangeValue = if (dataSpec.length != C.LENGTH_UNSET.toLong()) {
                "bytes=${dataSpec.position}-${dataSpec.position + dataSpec.length - 1L}"
            } else {
                "bytes=${dataSpec.position}-"
            }
            headers["Range"] = rangeValue
        }
        val hasAcceptEncoding = headers.keys.any { it.equals("Accept-Encoding", ignoreCase = true) }
        if (!hasAcceptEncoding && (dataSpec.flags and DataSpec.FLAG_ALLOW_GZIP) == 0) {
            headers["Accept-Encoding"] = "identity"
        }
        headers.forEach { (k, v) -> builder.header(k, v) }

        when (dataSpec.httpMethod) {
            DataSpec.HTTP_METHOD_POST -> builder.post((dataSpec.httpBody ?: ByteArray(0)).toRequestBody())
            DataSpec.HTTP_METHOD_HEAD -> builder.head()
            else -> builder.get()
        }
        return builder.build()
    }

    private fun skipFully(stream: InputStream, bytesToSkip: Long) {
        var remaining = bytesToSkip
        val skipBuf = ByteArray(4096)
        while (remaining > 0L) {
            if (Thread.currentThread().isInterrupted) {
                throw InterruptedIOException("Interrupted while skipping stream")
            }
            val read = stream.read(skipBuf, 0, min(remaining, skipBuf.size.toLong()).toInt())
            if (read == -1) {
                throw EOFException("Unexpected EOF while skipping $bytesToSkip bytes")
            }
            remaining -= read
        }
    }
}

@androidx.annotation.OptIn(UnstableApi::class)
internal fun buildExoPlayerScopedClient(
    context: Context,
    baseClient: OkHttpClient,
    apiService: HostApiService? = null
): OkHttpClient {
    val extraOrigin = apiService?.currentGatewayUrl()?.takeIf { it.isNotBlank() }
    val allowedOrigins = CoilImageAuthPolicy.pairedAllowedOrigins(context, extraOrigin)
    return CoilImageAuthPolicy.buildOriginScopedClient(
        baseClient = baseClient,
        allowedOrigins = allowedOrigins,
        isKnownTailcatLoopback = { targetUrl ->
            CoilImageAuthPolicy.isKnownTailcatLoopback(context, targetUrl)
        },
        blockHttpsDowngradeRedirect = true
    )
}

@androidx.annotation.OptIn(UnstableApi::class)
internal fun createStreamingExoPlayer(
    context: Context,
    uri: Uri,
    headers: Map<String, String>,
    customCacheKey: String? = null,
    apiService: HostApiService? = null,
    useCache: Boolean = true
): ExoPlayer {
    val scheme = uri.scheme.orEmpty().lowercase()
    val mediaItem = MediaItem.Builder()
        .setUri(uri)
        .apply {
            if (!customCacheKey.isNullOrBlank()) {
                setCustomCacheKey(customCacheKey)
            }
        }
        .build()
    return when {
        scheme == "http" || scheme == "https" -> {
            val baseClient = runCatching { RokBotApp.instance.okHttpClient }.getOrElse { OkHttpClient() }
            val scopedClient = buildExoPlayerScopedClient(context, baseClient, apiService)
            val httpFactory = OriginScopedOkHttpDataSource.Factory(scopedClient)
                .apply {
                    if (headers.isNotEmpty()) setDefaultRequestProperties(headers.toMutableMap())
                }
            val dataSourceFactory = if (useCache) {
                runCatching {
                    CacheDataSource.Factory()
                        .setCache(MediaDiskCache.getVideoCache(context))
                        .setUpstreamDataSourceFactory(httpFactory)
                        .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
                }.getOrElse { httpFactory }
            } else {
                httpFactory
            }
            ExoPlayer.Builder(context)
                .setMediaSourceFactory(DefaultMediaSourceFactory(dataSourceFactory))
                .build()
                .apply {
                    setMediaItem(mediaItem)
                    prepare()
                }
        }
        scheme == AttachmentChunkDataSource.SCHEME && apiService != null -> {
            val chunkFactory = AttachmentChunkDataSource.Factory(apiService)
            val dataSourceFactory = runCatching {
                CacheDataSource.Factory()
                    .setCache(MediaDiskCache.getVideoCache(context))
                    .setUpstreamDataSourceFactory(chunkFactory)
                    .setFlags(CacheDataSource.FLAG_IGNORE_CACHE_ON_ERROR)
            }.getOrElse { chunkFactory }
            ExoPlayer.Builder(context)
                .setMediaSourceFactory(DefaultMediaSourceFactory(dataSourceFactory))
                .build()
                .apply {
                    setMediaItem(mediaItem)
                    prepare()
                }
        }
        else -> {
            ExoPlayer.Builder(context).build().apply {
                setMediaItem(mediaItem)
                prepare()
            }
        }
    }
}

internal fun formatDurationSeconds(ms: Long): String {
    val totalSec = (ms.coerceAtLeast(0L) / 1000L).toInt()
    val m = totalSec / 60
    val s = totalSec % 60
    return "$m:${s.toString().padStart(2, '0')}"
}

private fun formatAttachmentBytes(bytes: Long): String {
    if (bytes < 1024L) return "$bytes B"
    val kb = bytes / 1024.0
    if (kb < 1024.0) return String.format("%.1f KB", kb)
    val mb = kb / 1024.0
    return String.format("%.1f MB", mb)
}

private val videoPosterMemoryCache = object : LruCache<String, Bitmap>(8 * 1024 * 1024) {
    override fun sizeOf(key: String, value: Bitmap): Int = value.allocationByteCount.coerceAtLeast(1)
}

internal fun clearVideoPosterMemoryCache() {
    videoPosterMemoryCache.evictAll()
}

internal suspend fun loadVideoPosterThumbnail(
    context: Context,
    ref: AttachmentRef,
    agentId: String,
    repository: ChatRepository
): ImageBitmap? = withContext(Dispatchers.IO) {
    val path = ref.resolvedPath?.takeIf { it.isNotBlank() } ?: return@withContext null
    val hostKey = repository.api.currentHostStorageKey()
    val stablePosterKey = MediaDiskCache.stableMediaCacheKey(hostKey, agentId, path, "poster")
    val cacheKey = "$hostKey|$agentId|$path"
    videoPosterMemoryCache.get(stablePosterKey)?.let { return@withContext it.asImageBitmap() }

    MediaDiskCache.peekPosterFile(context, stablePosterKey)?.let { persisted ->
        val decoded = runCatching { decodeSampledBitmapFile(persisted.absolutePath, 720) }.getOrNull()
        if (decoded != null) {
            videoPosterMemoryCache.put(stablePosterKey, decoded)
            return@withContext decoded.asImageBitmap()
        }
    }

    fun extractFromRetriever(configure: (MediaMetadataRetriever) -> Unit): Bitmap? {
        val retriever = MediaMetadataRetriever()
        return try {
            configure(retriever)
            retriever.getFrameAtTime(100_000L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                ?: retriever.getFrameAtTime(0L, MediaMetadataRetriever.OPTION_CLOSEST_SYNC)
                ?: retriever.frameAtTime
        } catch (_: Throwable) {
            null
        } finally {
            runCatching { retriever.release() }
        }
    }

    var rawBitmap: Bitmap? = when {
        path.startsWith("content://", true) || isExistingLocalFileUri(path) -> {
            extractFromRetriever { it.setDataSource(context, Uri.parse(path)) }
        }
        File(path).exists() && File(path).canRead() -> {
            extractFromRetriever { it.setDataSource(path) }
        }
        else -> {
            val strippedPath = stripFileSchemePath(path)
            val spec = runCatching { repository.api.attachmentStreamSpec(agentId, strippedPath) }.getOrNull()
            var bmp = if (spec != null) {
                extractFromRetriever { it.setDataSource(spec.url, spec.headers) }
            } else {
                null
            }
            if (bmp == null) {
                // Fallback for local/stream endpoints where MediaMetadataRetriever HTTP range seek fails
                // or Legacy Host lacks /local/attachments/stream (stream via readAttachmentChunk RPC).
                val safeName = ref.resolvedName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "video.mp4" }
                val mediaCache = File(context.cacheDir, "video_src_${cacheKey.hashCode()}_$safeName")
                val hasFile = (mediaCache.exists() && mediaCache.length() > 0L) ||
                    (spec != null && runCatching { repository.api.downloadStreamToFile(spec, mediaCache) }.getOrDefault(false)) ||
                    (repository.api.downloadAttachmentChunksToFile(agentId, path, mediaCache) != null)
                if (hasFile && mediaCache.exists() && mediaCache.length() > 0L) {
                    bmp = extractFromRetriever { it.setDataSource(mediaCache.absolutePath) }
                }
            }
            bmp
        }
    }

    val raw = rawBitmap ?: return@withContext null
    val maxDim = max(raw.width, raw.height)
    val scaled = if (maxDim > 720) {
        val scale = 720f / maxDim.toFloat()
        val w = max(1, (raw.width * scale).roundToInt())
        val h = max(1, (raw.height * scale).roundToInt())
        Bitmap.createScaledBitmap(raw, w, h, true).also {
            if (it !== raw) raw.recycle()
        }
    } else {
        raw
    }

    MediaDiskCache.putPosterBitmap(context, stablePosterKey, scaled)
    videoPosterMemoryCache.put(stablePosterKey, scaled)
    scaled.asImageBitmap()
}

internal suspend fun resolvePlaybackSpec(
    context: Context,
    ref: AttachmentRef,
    agentId: String,
    repository: ChatRepository,
    forceChunkDownload: Boolean = false
): Pair<Uri, Map<String, String>>? {
    val p = ref.resolvedPath?.takeIf { it.isNotBlank() } ?: return null
    if (p.startsWith("content://", true) || isExistingLocalFileUri(p)) {
        return Uri.parse(p) to emptyMap()
    }
    val localPath = stripFileSchemePath(p)
    val localFile = File(localPath)
    if (localFile.exists() && localFile.isFile && localFile.canRead()) {
        return Uri.fromFile(localFile) to emptyMap()
    }
    val safeName = ref.resolvedName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "media.mp4" }
    val hostKey = repository.api.currentHostStorageKey()
    val mediaCacheKey = MediaDiskCache.stableMediaCacheKey(hostKey, agentId, localPath, "media")
    val cachedFile = File(context.cacheDir, "media_${MediaDiskCache.sha256Hex(mediaCacheKey).take(24)}_$safeName")
    if (cachedFile.exists() && cachedFile.length() > 0L) {
        return Uri.fromFile(cachedFile) to emptyMap()
    }
    if (!forceChunkDownload) {
        val spec = repository.api.attachmentStreamSpec(agentId, localPath)
        if (spec != null) {
            return Uri.parse(spec.url) to spec.headers
        }
        // Stream chunk-by-chunk via ExoPlayer AttachmentChunkDataSource + SimpleCache
        // so Legacy Host videos play immediately without waiting for full download.
        return AttachmentChunkDataSource.buildUri(agentId, p) to emptyMap()
    }
    val mime = repository.api.downloadAttachmentChunksToFile(agentId, p, cachedFile)
    if (mime != null && cachedFile.exists() && cachedFile.length() > 0L) {
        return Uri.fromFile(cachedFile) to emptyMap()
    }
    return null
}

internal suspend fun exportAttachmentToMediaStoreOrShare(
    context: Context,
    ref: AttachmentRef,
    agentId: String,
    repository: ChatRepository,
    saveToGallery: Boolean
): Boolean {
    val p = ref.resolvedPath ?: return false
    val mime = ref.resolvedMime?.takeIf { it.isNotBlank() } ?: inferMimeFromExtension(ref.resolvedName)
    val safeName = ref.resolvedName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "attachment.bin" }
    val shareDir = File(context.cacheDir, "shared_media").apply { mkdirs() }
    val tempFile = File(shareDir, "export_${p.hashCode()}_$safeName")
    val downloaded = withContext(Dispatchers.IO) {
        if (tempFile.exists() && tempFile.length() > 0L) {
            true
        } else if (p.startsWith("content://", true)) {
            runCatching {
                context.contentResolver.openInputStream(Uri.parse(p))?.use { input ->
                    FileOutputStream(tempFile).use { out -> input.copyTo(out) }
                }
                tempFile.exists() && tempFile.length() > 0L
            }.getOrDefault(false)
        } else {
            val localFile = resolveLocalDeviceFile(p)
            if (localFile != null) {
                runCatching {
                    localFile.copyTo(tempFile, overwrite = true)
                    tempFile.exists() && tempFile.length() > 0L
                }.getOrDefault(false)
            } else {
                val strippedPath = stripFileSchemePath(p)
                val spec = repository.api.attachmentStreamSpec(agentId, strippedPath, download = true)
                if (spec != null && repository.api.downloadStreamToFile(spec, tempFile)) {
                    true
                } else if (repository.api.downloadAttachmentChunksToFile(agentId, p, tempFile) != null) {
                    true
                } else {
                    runCatching {
                        val (bytes, _) = repository.api.readAttachmentBytes(agentId, p)
                        tempFile.writeBytes(bytes)
                        true
                    }.getOrDefault(false)
                }
            }
        }
    }
    if (!downloaded || !tempFile.exists()) return false
    if (saveToGallery) {
        val bytes = withContext(Dispatchers.IO) { tempFile.readBytes() }
        return saveMediaBytesToDevice(context, bytes, ref.resolvedName, mime)
    }
    val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", tempFile)
    val intent = Intent(Intent.ACTION_SEND).apply {
        type = mime
        putExtra(Intent.EXTRA_STREAM, uri)
        addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    }
    context.startActivity(Intent.createChooser(intent, ref.resolvedName))
    return true
}

private suspend fun openAttachmentExternally(
    context: Context,
    ref: AttachmentRef,
    agentId: String,
    repository: ChatRepository
): Boolean {
    val p = ref.resolvedPath ?: return false
    val mime = ref.resolvedMime?.takeIf { it.isNotBlank() } ?: inferMimeFromExtension(ref.resolvedName)
    val safeName = ref.resolvedName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "attachment.bin" }
    val shareDir = File(context.cacheDir, "shared_media").apply { mkdirs() }
    val tempFile = File(shareDir, "open_${p.hashCode()}_$safeName")
    val downloaded = withContext(Dispatchers.IO) {
        if (tempFile.exists() && tempFile.length() > 0L) {
            true
        } else if (p.startsWith("content://", true)) {
            runCatching {
                context.contentResolver.openInputStream(Uri.parse(p))?.use { input ->
                    FileOutputStream(tempFile).use { out -> input.copyTo(out) }
                }
                tempFile.exists() && tempFile.length() > 0L
            }.getOrDefault(false)
        } else {
            val localFile = resolveLocalDeviceFile(p)
            if (localFile != null) {
                runCatching {
                    localFile.copyTo(tempFile, overwrite = true)
                    tempFile.exists() && tempFile.length() > 0L
                }.getOrDefault(false)
            } else {
                val strippedPath = stripFileSchemePath(p)
                val spec = repository.api.attachmentStreamSpec(agentId, strippedPath, download = true)
                if (spec != null && repository.api.downloadStreamToFile(spec, tempFile)) {
                    true
                } else if (repository.api.downloadAttachmentChunksToFile(agentId, p, tempFile) != null) {
                    true
                } else {
                    runCatching {
                        val (bytes, _) = repository.api.readAttachmentBytes(agentId, p)
                        tempFile.writeBytes(bytes)
                        true
                    }.getOrDefault(false)
                }
            }
        }
    }
    if (!downloaded || !tempFile.exists()) return false
    return runCatching {
        val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", tempFile)
        val intent = Intent(Intent.ACTION_VIEW).apply {
            setDataAndType(uri, mime)
            addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        context.startActivity(Intent.createChooser(intent, ref.resolvedName))
        true
    }.getOrDefault(false)
}

internal fun inferMimeFromExtension(name: String): String {
    val ext = name.substringAfterLast('.', "").lowercase()
    return when (ext) {
        "mp4", "m4v" -> "video/mp4"
        "mov" -> "video/quicktime"
        "webm" -> "video/webm"
        "mp3" -> "audio/mpeg"
        "m4a" -> "audio/mp4"
        "wav" -> "audio/wav"
        "ogg" -> "audio/ogg"
        "aac" -> "audio/aac"
        "pdf" -> "application/pdf"
        "html", "htm", "xhtml" -> "text/html"
        "css" -> "text/css"
        "js", "mjs" -> "application/javascript"
        "svg" -> "image/svg+xml"
        "csv" -> "text/csv"
        "tsv" -> "text/tab-separated-values"
        "xml" -> "application/xml"
        "doc" -> "application/msword"
        "docx" -> "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
        "xls" -> "application/vnd.ms-excel"
        "xlsx" -> "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        "ppt" -> "application/vnd.ms-powerpoint"
        "pptx" -> "application/vnd.openxmlformats-officedocument.presentationml.presentation"
        "txt", "log" -> "text/plain"
        "md", "markdown" -> "text/markdown"
        "json" -> "application/json"
        "zip" -> "application/zip"
        "png" -> "image/png"
        "jpg", "jpeg" -> "image/jpeg"
        "webp" -> "image/webp"
        "gif" -> "image/gif"
        else -> "application/octet-stream"
    }
}

@Composable
private fun StreamingVideoAttachmentCard(
    ref: AttachmentRef,
    agentId: String,
    repository: ChatRepository,
    mediaTargetKey: String? = null,
    isMediaOnlyEntry: Boolean = false
) {
    val context = LocalContext.current
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()
    val scrollSignal = LocalChatScrollSignal.current
    val mediaRegistry = LocalMediaTargetRegistry.current
    val liftedMediaKey = LocalLiftedMediaKey.current
    val rowLongPressState = LocalRowLongPressActiveState.current
    if (mediaTargetKey != null && mediaRegistry != null) {
        DisposableEffect(mediaTargetKey, mediaRegistry) {
            onDispose { mediaRegistry.remove(mediaTargetKey) }
        }
    }
    val hostStorageKey = remember(repository) { repository.api.currentHostStorageKey() }
    val stablePosterKey = remember(hostStorageKey, agentId, ref.resolvedPath) {
        ref.resolvedPath?.takeIf { it.isNotBlank() }?.let {
            MediaDiskCache.stableMediaCacheKey(hostStorageKey, agentId, it, "poster")
        }.orEmpty()
    }
    val stableVideoCacheKey = remember(hostStorageKey, agentId, ref.resolvedPath) {
        ref.resolvedPath?.takeIf { it.isNotBlank() }?.let {
            MediaDiskCache.stableMediaCacheKey(hostStorageKey, agentId, it, "video")
        }
    }
    var posterBitmap by remember(stablePosterKey) {
        val mem = if (stablePosterKey.isNotEmpty()) videoPosterMemoryCache.get(stablePosterKey)?.asImageBitmap() else null
        mutableStateOf(mem)
    }
    var durationMs by remember(ref.resolvedPath, ref.resolvedDurationMs) {
        mutableLongStateOf(ref.resolvedDurationMs ?: 0L)
    }
    var lightboxItem by remember(ref.resolvedPath) { mutableStateOf<MediaLightboxItem?>(null) }
    var loading by remember(ref.resolvedPath) { mutableStateOf(false) }

    fun launchVideoPlayback() {
        if (loading) return
        loading = true
        scope.launch {
            val spec = resolvePlaybackSpec(context, ref, agentId, repository)
            loading = false
            if (spec != null) {
                val primaryScheme = spec.first.scheme.orEmpty().lowercase()
                val rawPath = ref.resolvedPath
                val chunkFallback: (suspend () -> Pair<String, Map<String, String>>?)? =
                    if (!rawPath.isNullOrBlank() && (primaryScheme == "http" || primaryScheme == "https")) {
                        { AttachmentChunkDataSource.buildUri(agentId, rawPath).toString() to emptyMap() }
                    } else {
                        null
                    }
                lightboxItem = MediaLightboxItem(
                    source = spec.first.toString(),
                    name = ref.resolvedName,
                    caption = ref.caption,
                    mimeType = ref.resolvedMime ?: inferMimeFromExtension(ref.resolvedName),
                    headers = spec.second,
                    isVideo = true,
                    durationMs = durationMs.takeIf { it > 0L },
                    attachmentKey = stableVideoCacheKey,
                    rawPath = rawPath,
                    fallbackResolver = chunkFallback,
                    lazyResolver = {
                        resolvePlaybackSpec(context, ref, agentId, repository, forceChunkDownload = true)?.let { (uri, hdrs) ->
                            uri.toString() to hdrs
                        }
                    }
                )
            } else {
                Toast.makeText(context, if (isZh) "无法播放视频" else "Unable to play video", Toast.LENGTH_SHORT).show()
            }
        }
    }

    LaunchedEffect(ref.resolvedPath, agentId) {
        if (posterBitmap == null && scrollSignal.isScrolling) {
            awaitChatScrollSettled(scrollSignal, settleMs = FAST_SCROLL_NETWORK_SETTLE_MS)
        }
        if (posterBitmap == null) {
            posterBitmap = loadVideoPosterThumbnail(context, ref, agentId, repository)
        }
        if (durationMs <= 0L && !ref.resolvedPath.isNullOrBlank()) {
            val probed = withContext(Dispatchers.IO) {
                val r = MediaMetadataRetriever()
                try {
                    val p = ref.resolvedPath!!
                    when {
                        p.startsWith("content://", true) || isExistingLocalFileUri(p) ->
                            r.setDataSource(context, Uri.parse(p))
                        File(p).exists() && File(p).canRead() ->
                            r.setDataSource(p)
                        else -> {
                            val strippedPath = stripFileSchemePath(p)
                            val spec = runCatching { repository.api.attachmentStreamSpec(agentId, strippedPath) }.getOrNull()
                            if (spec != null) r.setDataSource(spec.url, spec.headers)
                        }
                    }
                    r.extractMetadata(MediaMetadataRetriever.METADATA_KEY_DURATION)?.toLongOrNull() ?: 0L
                } catch (_: Throwable) {
                    0L
                } finally {
                    runCatching { r.release() }
                }
            }
            if (probed > 0L) durationMs = probed
        }
    }

    val videoAspectKey = remember(hostStorageKey, agentId, ref.resolvedPath) {
        ref.resolvedPath?.takeIf { it.isNotBlank() }?.let { "$hostStorageKey|$agentId|$it" }
    }
    var cachedVideoRatio by remember(videoAspectKey) {
        mutableStateOf(videoAspectKey?.let { synchronized(videoAspectRatioCache) { videoAspectRatioCache.get(it) } })
    }
    LaunchedEffect(posterBitmap, videoAspectKey) {
        val poster = posterBitmap ?: return@LaunchedEffect
        if (ref.width == null || ref.height == null || ref.width <= 0 || ref.height <= 0) {
            if (poster.width > 0 && poster.height > 0) {
                val r = (poster.width.toFloat() / poster.height.toFloat()).coerceIn(0.55f, 2.4f)
                if (videoAspectKey != null) synchronized(videoAspectRatioCache) { videoAspectRatioCache.put(videoAspectKey, r) }
                if (cachedVideoRatio == null || kotlin.math.abs(cachedVideoRatio!! - r) > 0.02f) {
                    if (scrollSignal.isScrolling) {
                        awaitChatScrollSettled(scrollSignal, settleMs = 100L)
                    }
                    cachedVideoRatio = r
                }
            }
        }
    }
    val aspectRatio = remember(cachedVideoRatio, ref.width, ref.height) {
        val w = ref.width
        val h = ref.height
        if (w != null && h != null && w > 0 && h > 0) {
            (w.toFloat() / h.toFloat()).coerceIn(0.55f, 2.4f)
        } else {
            cachedVideoRatio ?: 1.4f // 280x200 fallback aspect
        }
    }
    var pressed by remember { mutableStateOf(false) }

    Box(
        modifier = Modifier
            .widthIn(max = 280.dp)
            .heightIn(max = 360.dp)
            .aspectRatio(aspectRatio, matchHeightConstraintsFirst = false)
            .then(
                if (mediaTargetKey != null && mediaRegistry != null) {
                    Modifier.onPlaced { coords ->
                        mediaRegistry[mediaTargetKey] = RegisteredMediaTarget(
                            key = mediaTargetKey,
                            ref = ref,
                            coords = coords,
                            isMediaOnlyEntry = isMediaOnlyEntry
                        )
                    }
                } else {
                    Modifier
                }
            )
            .graphicsLayer {
                alpha = if (mediaTargetKey != null && liftedMediaKey == mediaTargetKey) 0f else 1f
            }
            .clip(RoundedCornerShape(16.dp))
            .background(Color.Black)
            .mediaTapWithoutConsumingDown(
                enabled = !loading,
                rowLongPressState = rowLongPressState,
                onPressedChange = { pressed = it }
            ) {
                if (loading) return@mediaTapWithoutConsumingDown
                haptics.tick()
                launchVideoPlayback()
            },
        contentAlignment = Alignment.Center
    ) {
        posterBitmap?.let { poster ->
            Image(
                bitmap = poster,
                contentDescription = ref.resolvedName,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize()
            )
        }
        // Centered 56.dp play circle (rgba(0,0,0,0.45 -> 0.65))
        Box(
            modifier = Modifier
                .size(56.dp)
                .clip(CircleShape)
                .background(
                    Color.Black.copy(alpha = if (pressed) 0.65f else 0.45f)
                )
                .border(1.dp, Color.White.copy(alpha = 0.28f), CircleShape),
            contentAlignment = Alignment.Center
        ) {
            if (loading) {
                CircularProgressIndicator(
                    color = Color.White,
                    strokeWidth = 2.dp,
                    modifier = Modifier.size(22.dp)
                )
            } else {
                Icon(
                    imageVector = Icons.Rounded.PlayArrow,
                    contentDescription = tr("播放视频", "Play video"),
                    tint = Color.White,
                    modifier = Modifier.size(30.dp)
                )
            }
        }
        // Bottom-left 6.dp VideoDurationPill
        if (durationMs > 0L) {
            Surface(
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = Color.Black.copy(alpha = 0.45f),
                modifier = Modifier
                    .align(Alignment.BottomStart)
                    .padding(6.dp)
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(3.dp),
                    modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.PlayArrow,
                        contentDescription = null,
                        tint = Color.White,
                        modifier = Modifier.size(10.dp)
                    )
                    Text(
                        text = formatDurationSeconds(durationMs),
                        color = Color.White,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium,
                        style = TextStyle(fontFeatureSettings = "tnum")
                    )
                }
            }
        }
    }

    lightboxItem?.let { item ->
        MediaLightboxDialog(
            images = listOf(item),
            initialIndex = 0,
            onDismiss = { lightboxItem = null }
        )
    }
}

@Composable
internal fun LiftedMediaPreview(
    ref: AttachmentRef,
    agentId: String,
    repository: ChatRepository
) {
    val context = LocalContext.current
    val isVideo = isVideoAttachment(ref)
    if (isVideo) {
        val hostStorageKey = remember(repository) { repository.api.currentHostStorageKey() }
        val stablePosterKey = remember(hostStorageKey, agentId, ref.resolvedPath) {
            ref.resolvedPath?.takeIf { it.isNotBlank() }?.let {
                MediaDiskCache.stableMediaCacheKey(hostStorageKey, agentId, it, "poster")
            }.orEmpty()
        }
        var posterBitmap by remember(stablePosterKey) {
            val mem = if (stablePosterKey.isNotEmpty()) videoPosterMemoryCache.get(stablePosterKey)?.asImageBitmap() else null
            mutableStateOf(mem)
        }
        LaunchedEffect(ref.resolvedPath, agentId) {
            if (posterBitmap == null) {
                posterBitmap = loadVideoPosterThumbnail(context, ref, agentId, repository)
            }
        }
        val ratio = remember(ref.width, ref.height, posterBitmap) {
            val w = ref.width
            val h = ref.height
            when {
                w != null && h != null && w > 0 && h > 0 -> (w.toFloat() / h.toFloat()).coerceIn(0.55f, 2.4f)
                posterBitmap != null && posterBitmap!!.width > 0 && posterBitmap!!.height > 0 ->
                    (posterBitmap!!.width.toFloat() / posterBitmap!!.height.toFloat()).coerceIn(0.55f, 2.4f)
                else -> 1.4f
            }
        }
        Box(
            modifier = Modifier
                .widthIn(max = 280.dp)
                .heightIn(max = 360.dp)
                .aspectRatio(ratio, matchHeightConstraintsFirst = false)
                .clip(RoundedCornerShape(16.dp))
                .background(Color.Black),
            contentAlignment = Alignment.Center
        ) {
            posterBitmap?.let { poster ->
                Image(
                    bitmap = poster,
                    contentDescription = ref.resolvedName,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier.fillMaxSize()
                )
            }
            Box(
                modifier = Modifier
                    .size(56.dp)
                    .clip(CircleShape)
                    .background(Color.Black.copy(alpha = 0.45f))
                    .border(1.dp, Color.White.copy(alpha = 0.28f), CircleShape),
                contentAlignment = Alignment.Center
            ) {
                Icon(
                    imageVector = Icons.Rounded.PlayArrow,
                    contentDescription = null,
                    tint = Color.White,
                    modifier = Modifier.size(30.dp)
                )
            }
            val durMs = ref.resolvedDurationMs ?: 0L
            if (durMs > 0L) {
                Surface(
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = Color.Black.copy(alpha = 0.45f),
                    modifier = Modifier
                        .align(Alignment.BottomStart)
                        .padding(6.dp)
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(3.dp),
                        modifier = Modifier.padding(horizontal = 6.dp, vertical = 2.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.PlayArrow,
                            contentDescription = null,
                            tint = Color.White,
                            modifier = Modifier.size(10.dp)
                        )
                        Text(
                            text = formatDurationSeconds(durMs),
                            color = Color.White,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium,
                            style = TextStyle(fontFeatureSettings = "tnum")
                        )
                    }
                }
            }
        }
    } else {
        val explicitRatio = if (ref.width != null && ref.height != null && ref.width > 0 && ref.height > 0) {
            ref.width.toFloat() / ref.height.toFloat()
        } else null
        val (wDp, hDp) = computeSingleImageSizeDp(explicitRatio)
        AttachmentImageCard(
            ref = ref,
            agentId = agentId,
            repository = repository,
            targetMaxPx = 540,
            onOpenImage = {},
            modifier = Modifier.size(width = wDp.dp, height = hDp.dp)
        )
    }
}

private fun formatThoughtDuration(durationMs: Long?): String? {
    val ms = durationMs ?: return null
    if (ms <= 0L) return null
    val totalSec = (ms / 1000L).coerceAtLeast(1L)
    val mins = totalSec / 60L
    val secs = totalSec % 60L
    return if (mins > 0L) "${mins}m ${secs}s" else "${secs}s"
}

@Composable
fun ReasoningCardView(item: NormalizedChatItem.ReasoningCard) {
    val colors = RokBotPalette
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    var expanded by remember(item.entryId) { mutableStateOf(false) }
    val interactionSource = remember { MutableInteractionSource() }
    val pressed by interactionSource.collectIsPressedAsState()
    val chevronRot by animateFloatAsState(
        targetValue = if (expanded) 180f else 0f,
        animationSpec = tween(durationMillis = 200),
        label = "reasoning_chevron"
    )
    val durationText = formatThoughtDuration(item.durationMs)
    val label = when {
        item.isStreaming -> tr("思考中…", "Thinking…")
        durationText != null -> tr("已思考 $durationText", "Thought for $durationText")
        else -> tr("思考过程", "Thought process")
    }
    val streamingSnippet = remember(item.text, item.isStreaming, expanded) {
        if (!item.isStreaming || expanded || item.text.isBlank()) null
        else item.text.trim().lineSequence().filter { it.isNotBlank() }.lastOrNull()?.take(80)
    }

    var userToggled by remember(item.entryId) { mutableStateOf(false) }
    Column(
        modifier = if (userToggled) Modifier.animateContentSize(animationSpec = tween(220)) else Modifier
    ) {
        Surface(
            onClick = {
                haptics.tick()
                userToggled = true
                expanded = !expanded
            },
            interactionSource = interactionSource,
            shape = RoundedCornerShape(RokBotRadius.pill),
            color = colors.toolBubble,
            modifier = Modifier.alpha(if (pressed) 0.70f else 1f)
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Icon(
                    imageVector = Icons.Rounded.Psychology,
                    contentDescription = null,
                    tint = colors.textSecondary,
                    modifier = Modifier.size(16.dp)
                )
                Spacer(Modifier.width(6.dp))
                Text(label, color = colors.textSecondary, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                if (!streamingSnippet.isNullOrBlank()) {
                    Spacer(Modifier.width(6.dp))
                    Text(
                        text = streamingSnippet,
                        color = colors.textMuted,
                        fontSize = 12.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.widthIn(max = 160.dp)
                    )
                }
                Spacer(Modifier.width(4.dp))
                Icon(
                    imageVector = Icons.Rounded.ExpandMore,
                    contentDescription = null,
                    tint = colors.textMuted,
                    modifier = Modifier
                        .size(16.dp)
                        .graphicsLayer { rotationZ = chevronRot }
                )
            }
        }
        AnimatedVisibility(visible = expanded && item.text.isNotBlank()) {
            Surface(
                shape = RoundedCornerShape(14.dp),
                color = colors.toolBubble,
                modifier = Modifier
                    .padding(top = 6.dp)
                    .fillMaxWidth(0.94f)
            ) {
                Column(modifier = Modifier.padding(12.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.End
                    ) {
                        Row(
                            modifier = Modifier
                                .clip(RoundedCornerShape(RokBotRadius.pill))
                                .clickable {
                                    haptics.tick()
                                    copyToClipboard(context, item.text)
                                    Toast.makeText(context, if (isZh) "已复制" else "Copied", Toast.LENGTH_SHORT).show()
                                }
                                .padding(horizontal = 8.dp, vertical = 3.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Icon(Icons.Rounded.ContentCopy, contentDescription = tr("复制", "Copy"), tint = colors.textMuted, modifier = Modifier.size(13.dp))
                            Spacer(Modifier.width(4.dp))
                            Text(tr("复制", "Copy"), color = colors.textMuted, fontSize = 11.5.sp)
                        }
                    }
                    RokBotMarkdown(
                        content = item.text,
                        textColor = colors.textSecondary,
                        isStreaming = item.isStreaming
                    )
                }
            }
        }
    }
}

private fun toolIconForName(name: String): ImageVector {
    val n = name.lowercase()
    return when {
        n.contains("bash") || n.contains("exec") || n.contains("shell") || n.contains("terminal") -> Icons.Rounded.Terminal
        n.contains("search") || n.contains("web") || n.contains("fetch") || n.contains("browse") -> Icons.Rounded.Public
        n.contains("read") || n.contains("write") || n.contains("edit") || n.contains("file") -> Icons.Rounded.Description
        n.contains("computer") || n.contains("click") || n.contains("screen") || n.contains("gui") -> Icons.Rounded.Computer
        n.contains("memory") || n.contains("recall") -> Icons.Rounded.Psychology
        else -> Icons.Rounded.Build
    }
}

private fun localizedToolStatus(status: String, isError: Boolean, isZh: Boolean): String {
    if (isError) return if (isZh) "失败" else "Failed"
    return when (status.lowercase()) {
        "running", "in_progress", "starting" -> if (isZh) "运行中" else "Running"
        "pending", "queued" -> if (isZh) "排队中" else "Queued"
        "done", "completed", "success", "ok" -> if (isZh) "完成" else "Done"
        "error", "failed" -> if (isZh) "失败" else "Failed"
        else -> status
    }
}

private fun extractToolScreenshotPath(tc: NormalizedChatItem.ToolCallItem): String? {
    val combined = "${tc.inputJson}\n${tc.outputJson.orEmpty()}"
    val match = Regex("""(/[^"\s]+\.(?:png|jpg|jpeg|webp))""", RegexOption.IGNORE_CASE).find(combined)
    return match?.groupValues?.getOrNull(1)
}

@Composable
fun ToolGroupView(
    item: NormalizedChatItem.ToolGroup,
    onOpenComputer: ((String?) -> Unit)? = null,
    agentId: String = "",
    gatewayUrl: String? = null,
    repository: ChatRepository? = null,
    onOpenImage: (String) -> Unit = {},
    onOpenImageGallery: ((List<MediaLightboxItem>, Int) -> Unit)? = null
) {
    val cuaScreenshots = remember(item.items) {
        TranscriptNormalizer.extractCuaScreenshots(item)
    }
    if (cuaScreenshots.isEmpty() || repository == null) {
        return
    }
    AttachmentListSection(
        attachments = cuaScreenshots,
        agentId = agentId,
        gatewayUrl = gatewayUrl,
        repository = repository,
        onOpenImage = onOpenImage,
        onOpenImageGallery = onOpenImageGallery,
        entryId = item.entryId
    )
}

@Composable
fun FormCardView(
    item: NormalizedChatItem.FormCard,
    onRespondWidget: (String) -> Unit,
    onSubmitForm: (JsonObject) -> Unit,
    onDismiss: () -> Unit,
    onRespondWidgetAsync: (suspend (String) -> Result<Unit>)? = null,
    onSubmitFormAsync: (suspend (JsonObject) -> Result<Unit>)? = null,
    onDismissAsync: (suspend () -> Result<Unit>)? = null
) {
    InteractiveFormCard(
        item = item,
        onRespondWidget = onRespondWidget,
        onSubmitForm = onSubmitForm,
        onDismiss = onDismiss,
        onRespondWidgetAsync = onRespondWidgetAsync,
        onSubmitFormAsync = onSubmitFormAsync,
        onDismissAsync = onDismissAsync
    )
}

internal fun isAllowedInlineVncUrl(
    url: String?,
    allowedOrigins: Collection<String>,
    isKnownTailcatLoopback: (String) -> Boolean = { false }
): Boolean = CoilImageAuthPolicy.isAllowedAuthUrl(url, allowedOrigins, isKnownTailcatLoopback)

@SuppressLint("SetJavaScriptEnabled")
@Composable
fun HandoffBannerView(
    item: NormalizedChatItem.HandoffBanner,
    onTakeOver: (String?) -> Unit,
    agentId: String = "",
    repository: ChatRepository? = null
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    var liveVncUrl by remember(agentId, item.entryId, item.resolved) { mutableStateOf<String?>(null) }
    var snapshotDataUrl by remember(agentId, item.entryId, item.resolved) { mutableStateOf<String?>(null) }
    var boxState by remember(agentId, item.entryId, item.resolved) { mutableStateOf("") }

    LaunchedEffect(agentId, item.resolved, repository) {
        if (!item.resolved && repository != null && agentId.isNotBlank()) {
            while (true) {
                runCatching { repository.api.getForeverBoxStatus(agentId) }.onSuccess { status ->
                    boxState = status.state
                    liveVncUrl = status.vncUrl?.takeIf { it.isNotBlank() }
                        ?: status.windows.firstOrNull { it.vncUrl.isNotBlank() }?.vncUrl
                    val handoffObj = status.handoff
                    val snap = (handoffObj?.get("snapshot") as? JsonPrimitive)?.content
                        ?: (handoffObj?.get("holdFrameDataUrl") as? JsonPrimitive)?.content
                        ?: (handoffObj?.get("screenshot") as? JsonPrimitive)?.content
                        ?: (handoffObj?.get("imageUrl") as? JsonPrimitive)?.content
                    if (!snap.isNullOrBlank()) {
                        snapshotDataUrl = snap
                    }
                }
                delay(6000L)
            }
        }
    }

    val scrollSignal = LocalChatScrollSignal.current
    val initialResolved = remember(item.entryId) { item.resolved }
    val animateHandoff = item.resolved != initialResolved
    var decodedSnapshotBitmap by remember(snapshotDataUrl) { mutableStateOf<ImageBitmap?>(null) }
    LaunchedEffect(snapshotDataUrl) {
        val raw = snapshotDataUrl
        if (raw == null || !raw.startsWith("data:image/")) {
            decodedSnapshotBitmap = null
            return@LaunchedEffect
        }
        val commaIdx = raw.indexOf(',')
        if (commaIdx <= 0) {
            decodedSnapshotBitmap = null
            return@LaunchedEffect
        }
        awaitChatScrollSettled(scrollSignal, settleMs = 100L)
        decodedSnapshotBitmap = withContext(Dispatchers.IO) {
            runCatching {
                val bytes = Base64.decode(raw.substring(commaIdx + 1), Base64.DEFAULT)
                decodeSampledBitmapBytes(bytes, 720)?.asImageBitmap()
            }.getOrNull()
        }
    }

    Surface(
        shape = SquircleShape(RokBotRadius.card),
        color = colors.bgCard,
        border = BorderStroke(
            RokBotSize.border,
            if (item.resolved) colors.border else colors.warning.copy(alpha = 0.6f)
        ),
        modifier = Modifier
            .fillMaxWidth()
            .then(if (animateHandoff) Modifier.animateContentSize(tween(260, easing = FastOutSlowInEasing)) else Modifier)
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            if (!item.resolved) {
                val targetReqId = item.handoffRequestId ?: item.entryId
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(142.dp)
                        .background(colors.bgSurface2)
                        .clickable {
                            haptics.lightClick()
                            onTakeOver(targetReqId)
                        }
                ) {
                    val snapBmp = decodedSnapshotBitmap
                    when {
                        snapBmp != null -> {
                            Image(
                                bitmap = snapBmp,
                                contentDescription = null,
                                contentScale = ContentScale.Crop,
                                modifier = Modifier.fillMaxSize()
                            )
                        }
                        !snapshotDataUrl.isNullOrBlank() -> {
                            val rawSnapUrl = snapshotDataUrl!!
                            val ctx = LocalContext.current
                            val memKey = remember(rawSnapUrl) { "handoff:${rawSnapUrl.length}:${fastStringFingerprint(rawSnapUrl)}" }
                            val hasHit = remember(memKey, ctx) {
                                coil3.SingletonImageLoader.get(ctx).memoryCache
                                    ?.get(coil3.memory.MemoryCache.Key(memKey)) != null
                            }
                            var gateOpen by remember(memKey, hasHit) {
                                mutableStateOf(hasHit || !scrollSignal.isScrolling)
                            }
                            LaunchedEffect(memKey, hasHit) {
                                if (!gateOpen) {
                                    awaitChatScrollSettled(scrollSignal, settleMs = 100L)
                                    gateOpen = true
                                }
                            }
                            if (gateOpen) {
                                val req = remember(rawSnapUrl, memKey, ctx) {
                                    ImageRequest.Builder(ctx)
                                        .data(rawSnapUrl)
                                        .size(720, 400)
                                        .precision(coil3.size.Precision.INEXACT)
                                        .memoryCacheKey(memKey)
                                        .build()
                                }
                                AsyncImage(
                                    model = req,
                                    contentDescription = null,
                                    contentScale = ContentScale.Crop,
                                    modifier = Modifier.fillMaxSize()
                                )
                            }
                        }
                        !liveVncUrl.isNullOrBlank() -> {
                            val context = LocalContext.current
                            val baseGw = runCatching { repository?.api?.currentGatewayUrl() }.getOrNull()?.trimEnd('/').orEmpty()
                            val allowedVncOrigins = remember(context, baseGw) {
                                CoilImageAuthPolicy.pairedAllowedOrigins(context, baseGw.takeIf { it.isNotBlank() })
                            }
                            val latestAllowedVncOrigins by rememberUpdatedState(allowedVncOrigins)
                            val resolvedPreviewUrl = remember(liveVncUrl, baseGw) {
                                val raw = liveVncUrl!!.trim()
                                val abs = when {
                                    raw.startsWith("http://", ignoreCase = true) || raw.startsWith("https://", ignoreCase = true) -> raw
                                    raw.startsWith("/") && baseGw.isNotBlank() -> "$baseGw$raw"
                                    baseGw.isNotBlank() -> "$baseGw/$raw"
                                    else -> raw
                                }
                                dev.rokbot.nativeapp.ComputerViewerActivity.enforceVncQueryParams(
                                    abs,
                                    false,
                                    "scale"
                                )
                            }
                            val viewOnlyUrl = resolvedPreviewUrl
                            val handoffWebReady = rememberScrollSettledWebViewReady(viewOnlyUrl, settleMs = 140L)
                            if (handoffWebReady) {
                                AndroidView(
                                    factory = { ctx ->
                                        WebView(ctx).apply {
                                            settings.javaScriptEnabled = true
                                            settings.useWideViewPort = true
                                            settings.loadWithOverviewMode = true
                                            settings.domStorageEnabled = true
                                            settings.allowFileAccess = false
                                            settings.allowContentAccess = false
                                            @Suppress("DEPRECATION")
                                            settings.allowFileAccessFromFileURLs = false
                                            @Suppress("DEPRECATION")
                                            settings.allowUniversalAccessFromFileURLs = false
                                            settings.setGeolocationEnabled(false)
                                            settings.setSupportMultipleWindows(false)
                                            settings.javaScriptCanOpenWindowsAutomatically = false
                                            settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
                                            CookieManager.getInstance().setAcceptThirdPartyCookies(this, false)
                                            isClickable = false
                                            isFocusable = false
                                            webViewClient = object : WebViewClient() {
                                                override fun shouldOverrideUrlLoading(
                                                    view: WebView?,
                                                    request: WebResourceRequest?
                                                ): Boolean {
                                                    val targetUrl = request?.url?.toString()
                                                    return !isAllowedInlineVncUrl(
                                                        url = targetUrl,
                                                        allowedOrigins = latestAllowedVncOrigins,
                                                        isKnownTailcatLoopback = { u ->
                                                            CoilImageAuthPolicy.isKnownTailcatLoopback(ctx, u)
                                                        }
                                                    )
                                                }

                                                @Suppress("DEPRECATION")
                                                override fun shouldOverrideUrlLoading(
                                                    view: WebView?,
                                                    url: String?
                                                ): Boolean {
                                                    return !isAllowedInlineVncUrl(
                                                        url = url,
                                                        allowedOrigins = latestAllowedVncOrigins,
                                                        isKnownTailcatLoopback = { u ->
                                                            CoilImageAuthPolicy.isKnownTailcatLoopback(ctx, u)
                                                        }
                                                    )
                                                }

                                                override fun onPageStarted(view: WebView?, url: String?, favicon: android.graphics.Bitmap?) {
                                                    super.onPageStarted(view, url, favicon)
                                                    view?.evaluateJavascript("try{delete window.VideoDecoder;}catch(_e){}", null)
                                                }
                                                override fun onPageFinished(view: WebView?, url: String?) {
                                                    super.onPageFinished(view, url)
                                                    view?.evaluateJavascript(
                                                        "(function(){if(document.getElementById('rok-preview-css'))return;var s=document.createElement('style');s.id='rok-preview-css';s.textContent='#noVNC_control_bar_anchor,#noVNC_hint_anchor,#noVNC_control_bar_hint,#noVNC_status,#noVNC_transition,#noVNC_connect_dlg{display:none!important;}html,body{background:#000!important;margin:0!important;overflow:hidden!important;}';document.head&&document.head.appendChild(s);})();",
                                                        null
                                                    )
                                                }
                                            }
                                            if (isAllowedInlineVncUrl(
                                                    url = viewOnlyUrl,
                                                    allowedOrigins = latestAllowedVncOrigins,
                                                    isKnownTailcatLoopback = { u ->
                                                        CoilImageAuthPolicy.isKnownTailcatLoopback(ctx, u)
                                                    }
                                                )
                                            ) {
                                                tag = viewOnlyUrl
                                                loadUrl(viewOnlyUrl)
                                            } else {
                                                tag = null
                                            }
                                        }
                                    },
                                    update = { wv ->
                                        if (wv.tag != viewOnlyUrl) {
                                            if (isAllowedInlineVncUrl(
                                                    url = viewOnlyUrl,
                                                    allowedOrigins = latestAllowedVncOrigins,
                                                    isKnownTailcatLoopback = { u ->
                                                        CoilImageAuthPolicy.isKnownTailcatLoopback(wv.context, u)
                                                    }
                                                )
                                            ) {
                                                wv.tag = viewOnlyUrl
                                                wv.loadUrl(viewOnlyUrl)
                                            } else {
                                                wv.tag = null
                                                wv.stopLoading()
                                            }
                                        }
                                    },
                                    onRelease = { wv ->
                                        wv.tag = null
                                        wv.stopLoading()
                                        wv.destroy()
                                    },
                                    modifier = Modifier.fillMaxSize()
                                )
                            } else {
                                ShimmerBox(modifier = Modifier.fillMaxSize())
                            }
                            // Intercept touch over WebView so tapping anywhere takes over
                            Box(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .clickable {
                                        haptics.lightClick()
                                        onTakeOver(targetReqId)
                                    }
                            )
                        }
                        else -> {
                            ShimmerBox(modifier = Modifier.fillMaxSize())
                            Column(
                                modifier = Modifier.align(Alignment.Center),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(6.dp)
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Computer,
                                    contentDescription = null,
                                    tint = colors.textMuted,
                                    modifier = Modifier.size(28.dp)
                                )
                                Text(
                                    text = tr("实时桌面画面", "Live desktop preview"),
                                    color = colors.textMuted,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium
                                )
                            }
                        }
                    }

                    // Bottom gradient scrim + subtle tap hint
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(44.dp)
                            .align(Alignment.BottomCenter)
                            .background(
                                Brush.verticalGradient(
                                    listOf(Color.Transparent, Color.Black.copy(alpha = 0.45f))
                                )
                            )
                    )
                    Surface(
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = Color.Black.copy(alpha = 0.56f),
                        modifier = Modifier
                            .align(Alignment.TopStart)
                            .padding(10.dp)
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp)
                        ) {
                            Box(
                                modifier = Modifier
                                    .size(7.dp)
                                    .clip(CircleShape)
                                    .background(
                                        if (boxState.equals("running", ignoreCase = true) || !liveVncUrl.isNullOrBlank()) {
                                            colors.success
                                        } else {
                                            colors.warning
                                        }
                                    )
                            )
                            Text(
                                text = tr("等待人工接管", "LIVE HANDOFF"),
                                color = Color.White,
                                fontSize = 11.sp,
                                fontWeight = FontWeight.SemiBold
                            )
                        }
                    }
                    Row(
                        modifier = Modifier
                            .align(Alignment.BottomEnd)
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp)
                    ) {
                        Text(
                            text = tr("点击接管桌面", "Tap to take over"),
                            color = Color.White.copy(alpha = 0.92f),
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium
                        )
                        Icon(
                            imageVector = Icons.Rounded.OpenInFull,
                            contentDescription = null,
                            tint = Color.White.copy(alpha = 0.92f),
                            modifier = Modifier.size(13.dp)
                        )
                    }
                }
            }

            Row(
                modifier = Modifier.padding(14.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Icon(
                    imageVector = if (item.resolved) Icons.Rounded.CheckCircle else Icons.Rounded.Computer,
                    contentDescription = null,
                    tint = if (item.resolved) colors.success else colors.warning,
                    modifier = Modifier.size(22.dp)
                )
                Spacer(Modifier.width(12.dp))
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = if (item.resolved) tr("已完成人工接管", "Computer handoff completed") else tr("接管电脑", "Take over computer"),
                        color = colors.textPrimary,
                        fontWeight = FontWeight.SemiBold
                    )
                    if (item.reason.isNotBlank()) {
                        Text(item.reason, color = colors.textSecondary, fontSize = 13.sp)
                    }
                }
                if (item.resolved) {
                    Surface(
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = colors.success.copy(alpha = 0.14f)
                    ) {
                        Text(
                            text = tr("已接管", "Resolved"),
                            color = colors.success,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 5.dp)
                        )
                    }
                } else {
                    Button(
                        onClick = {
                            haptics.lightClick()
                            onTakeOver(item.handoffRequestId ?: item.entryId)
                        },
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        colors = ButtonDefaults.buttonColors(containerColor = colors.accent, contentColor = colors.accentText)
                    ) {
                        Text(tr("打开", "Open"))
                    }
                }
            }
        }
    }
}

@Composable
fun RichCardBubbleView(
    item: NormalizedChatItem.RichCard,
    modifier: Modifier = Modifier,
    agentId: String? = null,
    gatewayUrl: String? = null,
    repository: ChatRepository? = null,
    onOpenDocument: ((path: String, fileName: String, mimeType: String) -> Unit)? = null,
) {
    dev.rokbot.app.ui.chat.cards.RichCardView(
        item = item,
        modifier = modifier,
        agentId = agentId,
        gatewayUrl = gatewayUrl,
        repository = repository,
        onOpenDocument = onOpenDocument
    )
}

@Composable
fun RoutineSuggestionCardView(
    item: NormalizedChatItem.RoutineSuggestionCard,
    agentId: String,
    repository: ChatRepository
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()
    var localState by remember(item.entryId, item.accepted, item.dismissed) {
        mutableStateOf(
            when {
                item.accepted -> "added"
                item.dismissed -> "dismissed"
                else -> "pending"
            }
        )
    }
    val initialRoutineState = remember(item.entryId) { localState }
    val routineStateMutated = localState != initialRoutineState
    var submitting by remember { mutableStateOf(false) }
    var errorMsg by remember { mutableStateOf<String?>(null) }

    Surface(
        shape = SquircleShape(RokBotRadius.card),
        color = colors.bgCard,
        border = BorderStroke(RokBotSize.border, colors.border),
        modifier = Modifier
            .fillMaxWidth()
            .then(if (routineStateMutated) Modifier.animateContentSize(tween(260, easing = FastOutSlowInEasing)) else Modifier)
    ) {
        AnimatedContent(
            targetState = localState,
            transitionSpec = {
                fadeIn(tween(260, easing = FastOutSlowInEasing)) togetherWith
                    fadeOut(tween(260, easing = FastOutSlowInEasing))
            },
            label = "routineSuggestionState"
        ) { state ->
            if (state != "pending") {
                val added = state == "added"
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 14.dp, vertical = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Icon(
                        imageVector = if (added) Icons.Rounded.CheckCircle else Icons.Rounded.Close,
                        contentDescription = null,
                        tint = if (added) colors.success else colors.textMuted,
                        modifier = Modifier.size(18.dp)
                    )
                    Text(
                        text = if (added) {
                            tr("已添加到定时任务：${item.title}", "Added routine: ${item.title}")
                        } else {
                            tr("已忽略建议：${item.title}", "Dismissed: ${item.title}")
                        },
                        color = if (added) colors.textPrimary else colors.textMuted,
                        fontSize = 13.5.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                }
            } else {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        Surface(
                            shape = RoundedCornerShape(10.dp),
                            color = colors.blueAccent.copy(alpha = 0.14f)
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Schedule,
                                contentDescription = null,
                                tint = colors.blueAccent,
                                modifier = Modifier
                                    .padding(8.dp)
                                    .size(18.dp)
                            )
                        }
                        Column(modifier = Modifier.weight(1f)) {
                            Text(
                                text = item.title.ifBlank { tr("建议定时任务", "Suggested Routine") },
                                color = colors.textPrimary,
                                fontSize = 15.sp,
                                fontWeight = FontWeight.SemiBold,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis
                            )
                            if (item.cron.isNotBlank()) {
                                Text(
                                    text = item.cron,
                                    color = colors.textMuted,
                                    fontSize = 12.sp,
                                    fontFamily = FontFamily.Monospace
                                )
                            }
                        }
                    }

                    if (!item.description.isNullOrBlank()) {
                        Text(
                            text = item.description.orEmpty(),
                            color = colors.textSecondary,
                            fontSize = 13.5.sp,
                            lineHeight = 19.sp
                        )
                    }

                    if (!errorMsg.isNullOrBlank()) {
                        Text(
                            text = errorMsg!!,
                            color = colors.danger,
                            fontSize = 12.sp
                        )
                    }

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(8.dp)
                    ) {
                        Button(
                            onClick = {
                                if (submitting) return@Button
                                haptics.confirm()
                                errorMsg = null
                                submitting = true
                                scope.launch {
                                    runCatching {
                                        repository.api.createAgentAutomation(
                                            agentId = agentId,
                                            name = item.title.ifBlank { if (isZh) "定时任务" else "Routine" },
                                            cron = item.cron,
                                            prompt = item.prompt.ifBlank { item.description.orEmpty() }
                                        )
                                    }.onSuccess {
                                        submitting = false
                                        localState = "added"
                                    }.onFailure { err ->
                                        submitting = false
                                        errorMsg = err.message ?: if (isZh) "添加失败" else "Failed to add routine"
                                    }
                                }
                            },
                            enabled = !submitting,
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.accent,
                                contentColor = colors.accentText
                            ),
                            modifier = Modifier.weight(1f)
                        ) {
                            if (submitting) {
                                CircularProgressIndicator(
                                    modifier = Modifier.size(15.dp),
                                    strokeWidth = 2.dp,
                                    color = colors.accentText
                                )
                            } else {
                                Text(tr("添加", "Add"), fontWeight = FontWeight.SemiBold)
                            }
                        }

                        OutlinedButton(
                            onClick = {
                                if (submitting) return@OutlinedButton
                                haptics.tick()
                                localState = "dismissed"
                            },
                            enabled = !submitting,
                            shape = RoundedCornerShape(RokBotRadius.pill),
                            border = BorderStroke(RokBotSize.border, colors.border),
                            colors = ButtonDefaults.outlinedButtonColors(contentColor = colors.textSecondary),
                            modifier = Modifier.weight(1f)
                        ) {
                            Text(tr("忽略", "Dismiss"), fontWeight = FontWeight.Medium)
                        }
                    }
                }
            }
        }
    }
}

@Composable
fun SubagentRowView(
    item: NormalizedChatItem.SubagentRow,
    allAgents: List<AgentSummary> = emptyList(),
    gatewayUrl: String? = null
) {
    AgentCommChip(item = item, allAgents = allAgents, gatewayUrl = gatewayUrl)
}

@Composable
fun AgentCommChip(
    item: NormalizedChatItem.SubagentRow,
    allAgents: List<AgentSummary> = emptyList(),
    gatewayUrl: String? = null
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    var showExchangeSheet by remember { mutableStateOf(false) }
    val interactionSource = remember { MutableInteractionSource() }
    val pressed by interactionSource.collectIsPressedAsState()
    val statusLower = item.status.lowercase()
    val isRunning = statusLower in setOf("running", "starting", "spawning", "queued", "pending", "in_progress")
    val isError = statusLower in setOf("error", "failed")
    val peerBot = remember(allAgents, item.toAgentId, item.fromAgentId, item.subagentId, item.name) {
        allAgents.find { it.id == item.toAgentId || it.id == item.subagentId || it.id == item.fromAgentId || it.name == item.name }
    }

    Surface(
        onClick = {
            haptics.tick()
            showExchangeSheet = true
        },
        interactionSource = interactionSource,
        shape = RoundedCornerShape(14.dp),
        color = colors.toolBubble,
        modifier = Modifier.alpha(if (pressed) 0.60f else 1f)
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 11.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            if (peerBot != null) {
                AgentAvatar(
                    agent = peerBot,
                    allAgents = allAgents,
                    gatewayUrl = gatewayUrl,
                    size = 20.dp
                )
            } else {
                Icon(Icons.Rounded.SmartToy, contentDescription = null, tint = colors.textSecondary, modifier = Modifier.size(16.dp))
            }
            Spacer(Modifier.width(8.dp))
            Text(
                text = item.name,
                color = colors.textPrimary,
                fontSize = 13.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false)
            )
            Spacer(Modifier.width(8.dp))
            when {
                isRunning -> CircularProgressIndicator(modifier = Modifier.size(13.dp), strokeWidth = 2.dp, color = colors.blueAccent)
                isError -> Icon(Icons.Rounded.ErrorOutline, contentDescription = null, tint = colors.danger, modifier = Modifier.size(15.dp))
                else -> Icon(Icons.Rounded.CheckCircleOutline, contentDescription = null, tint = colors.success, modifier = Modifier.size(15.dp))
            }
            Spacer(Modifier.width(4.dp))
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                contentDescription = null,
                tint = colors.textMuted,
                modifier = Modifier.size(15.dp)
            )
        }
    }

    if (showExchangeSheet) {
        ModalBottomSheet(
            onDismissRequest = { showExchangeSheet = false },
            containerColor = colors.bgHeader,
            shape = SquircleSheetShape()
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .padding(horizontal = 18.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                Row(verticalAlignment = Alignment.CenterVertically) {
                    if (peerBot != null) {
                        AgentAvatar(agent = peerBot, allAgents = allAgents, gatewayUrl = gatewayUrl, size = 34.dp)
                        Spacer(Modifier.width(10.dp))
                    }
                    Column(modifier = Modifier.weight(1f)) {
                        Text(item.name, color = colors.textPrimary, fontSize = 16.sp, fontWeight = FontWeight.Bold)
                        Text(localizedToolStatus(item.status, isError, isZh), color = if (isError) colors.danger else colors.textMuted, fontSize = 12.5.sp)
                    }
                }
                if (!item.promptText.isNullOrBlank()) {
                    Surface(shape = RoundedCornerShape(12.dp), color = colors.bgCard, border = BorderStroke(RokBotSize.border, colors.border)) {
                        Column(modifier = Modifier.fillMaxWidth().padding(12.dp)) {
                            Text(tr("委派任务", "Delegated Prompt"), color = colors.textMuted, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
                            Spacer(Modifier.height(4.dp))
                            SelectionContainer {
                                Text(item.promptText, color = colors.textPrimary, fontSize = 13.5.sp, lineHeight = 19.sp)
                            }
                        }
                    }
                }
                if (!item.summary.isNullOrBlank()) {
                    Surface(shape = RoundedCornerShape(12.dp), color = colors.bgCard, border = BorderStroke(RokBotSize.border, colors.border)) {
                        Column(modifier = Modifier.fillMaxWidth().padding(12.dp)) {
                            Text(tr("执行结果", "Exchange Summary"), color = colors.textMuted, fontSize = 11.5.sp, fontWeight = FontWeight.Medium)
                            Spacer(Modifier.height(4.dp))
                            SelectionContainer {
                                RokBotMarkdown(content = item.summary, textColor = colors.textPrimary)
                            }
                        }
                    }
                }
                Spacer(Modifier.height(12.dp))
            }
        }
    }
}

@Composable
fun CompactionDividerView() {
    val colors = RokBotPalette
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        HorizontalDivider(modifier = Modifier.weight(1f), thickness = RokBotSize.divider, color = colors.border)
        Text(
            text = tr("上下文已压缩", "Context compacted"),
            color = colors.textMuted,
            fontSize = 12.sp,
            modifier = Modifier.padding(horizontal = 10.dp)
        )
        HorizontalDivider(modifier = Modifier.weight(1f), thickness = RokBotSize.divider, color = colors.border)
    }
}

@Composable
fun TurnErrorChipView(
    item: NormalizedChatItem.TurnErrorChip,
    onRetry: () -> Unit
) {
    val colors = RokBotPalette
    Surface(
        shape = RoundedCornerShape(14.dp),
        color = colors.danger.copy(alpha = 0.12f),
        border = BorderStroke(RokBotSize.border, colors.danger.copy(alpha = 0.4f))
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically
        ) {
            Icon(Icons.Rounded.ErrorOutline, contentDescription = null, tint = colors.danger, modifier = Modifier.size(16.dp))
            Spacer(Modifier.width(8.dp))
            Text(item.errorText, color = colors.danger, fontSize = 13.sp, modifier = Modifier.weight(1f))
            TextButton(onClick = onRetry) {
                Text(tr("重试", "Retry"), color = colors.danger)
            }
        }
    }
}

internal fun prepareViewerImageSource(context: Context, imageSource: String): ZoomImageView.Source? {
    if (imageSource.isBlank()) return null
    if (imageSource.startsWith("http://", ignoreCase = true) || imageSource.startsWith("https://", ignoreCase = true)) {
        return null
    }

    val key = ImageViewerMath.sourceKey(imageSource)
    var reusedExisting = false
    val targetFile: File = runCatching {
        if (imageSource.startsWith("/") || imageSource.startsWith("file://", ignoreCase = true)) {
            val localPath = if (imageSource.startsWith("file://", ignoreCase = true)) {
                Uri.parse(imageSource).path
            } else {
                imageSource
            }
            val file = localPath?.let(::File) ?: return null
            if (!file.exists() || !file.canRead() || file.length() <= 0L) return null
            reusedExisting = true
            return@runCatching file
        }

        val outFile = File(context.cacheDir, "viewer_$key.img")
        if (outFile.exists() && outFile.length() > 0L) {
            reusedExisting = true
            return@runCatching outFile
        }

        val tmp = File.createTempFile("viewer_${key}_", ".tmp", context.cacheDir)
        try {
            if (imageSource.startsWith("data:", ignoreCase = true)) {
                val comma = imageSource.indexOf(',')
                val header = if (comma > 5) imageSource.substring(5, comma).lowercase() else ""
                if (header.isNotEmpty() && !header.startsWith("image/")) {
                    return null
                }
                val payloadStart = ImageViewerMath.base64PayloadStart(imageSource)
                if (payloadStart >= 0) {
                    BufferedOutputStream(FileOutputStream(tmp)).use { out ->
                        ImageViewerMath.decodeBase64(imageSource, payloadStart, out)
                    }
                } else {
                    val idx = imageSource.indexOf("base64,", ignoreCase = true)
                    if (idx < 0) return null
                    val bytes = Base64.decode(imageSource.substring(idx + 7), Base64.DEFAULT)
                    FileOutputStream(tmp).use { it.write(bytes) }
                }
            } else if (imageSource.startsWith("content://", ignoreCase = true)) {
                val uri = Uri.parse(imageSource)
                val mime = runCatching { context.contentResolver.getType(uri) }.getOrNull()
                if (mime != null && !mime.startsWith("image/", ignoreCase = true)) {
                    return null
                }
                val copied = context.contentResolver.openInputStream(uri)?.use { inp ->
                    FileOutputStream(tmp).use { out -> inp.copyTo(out) > 0L }
                } ?: false
                if (!copied) return null
            } else {
                return null
            }

            if (tmp.length() <= 0L) return null
            if (!tmp.renameTo(outFile)) {
                tmp.copyTo(outFile, overwrite = true)
                tmp.delete()
            }
            outFile
        } finally {
            if (tmp.exists()) {
                tmp.delete()
            }
        }
    }.getOrNull() ?: return null

    return runCatching {
        val opts = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeFile(targetFile.absolutePath, opts)
        if (opts.outWidth <= 0 || opts.outHeight <= 0) {
            if (!reusedExisting) {
                targetFile.delete()
            }
            return null
        }
        val exif = runCatching { ExifInterface(targetFile.absolutePath) }.getOrNull()
        val rot = ImageViewerMath.rotationOf(
            exif?.getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)
                ?: ExifInterface.ORIENTATION_NORMAL
        )
        ZoomImageView.Source(key, targetFile.absolutePath, opts.outWidth, opts.outHeight, rot)
    }.getOrNull()
}

@Composable
fun FullscreenZoomImageDialog(
    imageSource: String,
    onDismiss: () -> Unit
) {
    MediaLightboxDialog(
        images = listOf(MediaLightboxItem(source = imageSource)),
        initialIndex = 0,
        onDismiss = onDismiss
    )
}

fun isImageAttachment(ref: AttachmentRef): Boolean {
    if (ref.kind.equals("image", ignoreCase = true)) return true
    val mime = ref.resolvedMime?.lowercase().orEmpty()
    if (mime.startsWith("image/")) return true
    if (ref.dataUrl?.startsWith("data:image/", ignoreCase = true) == true) return true
    val cleanName = ref.resolvedName.substringBefore('?').substringBefore('#').lowercase()
    return cleanName.endsWith(".png") || cleanName.endsWith(".jpg") || cleanName.endsWith(".jpeg") ||
        cleanName.endsWith(".jfif") || cleanName.endsWith(".webp") || cleanName.endsWith(".gif") ||
        cleanName.endsWith(".heic") || cleanName.endsWith(".heif") || cleanName.endsWith(".avif") ||
        cleanName.endsWith(".bmp")
}

private fun isAudioAttachment(ref: AttachmentRef): Boolean {
    if (ref.kind == "audio") return true
    val mime = ref.resolvedMime?.lowercase().orEmpty()
    if (mime.startsWith("audio/")) return true
    val name = ref.resolvedName.lowercase()
    return name.endsWith(".mp3") || name.endsWith(".wav") || name.endsWith(".m4a") ||
        name.endsWith(".ogg") || name.endsWith(".aac") || name.endsWith(".flac") || name.endsWith(".opus")
}

internal fun isVideoAttachment(ref: AttachmentRef): Boolean {
    if (ref.kind == "video") return true
    val mime = ref.resolvedMime?.lowercase().orEmpty()
    if (mime.startsWith("video/")) return true
    val name = ref.resolvedName.lowercase()
    return name.endsWith(".mp4") || name.endsWith(".mov") || name.endsWith(".webm") ||
        name.endsWith(".mkv") || name.endsWith(".avi") || name.endsWith(".m4v")
}

private fun isVideoOrAudio(ref: AttachmentRef): Boolean = isAudioAttachment(ref) || isVideoAttachment(ref)

fun copyToClipboard(context: Context, text: String) {
    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return
    cm.setPrimaryClip(ClipData.newPlainText("RokBot", text))
}

/** Copies image bytes to system clipboard using FileProvider URI (`${packageName}.fileprovider`). */
suspend fun copyImageBytesToClipboard(context: Context, bytes: ByteArray, fileName: String): Boolean =
    withContext(Dispatchers.IO) {
        runCatching {
            val dir = File(context.cacheDir, "shared_images").apply { mkdirs() }
            val safeName = fileName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "image.png" }
            val file = File(dir, safeName)
            FileOutputStream(file).use { it.write(bytes) }
            val uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
            val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager ?: return@runCatching false
            cm.setPrimaryClip(ClipData.newUri(context.contentResolver, "RokBot Image", uri))
            true
        }.getOrDefault(false)
    }

private suspend fun saveMediaToDeviceWithWriter(
    context: Context,
    fileName: String,
    mimeType: String,
    writer: (OutputStream) -> Unit
): Boolean = withContext(Dispatchers.IO) {
    runCatching {
        val isImage = mimeType.startsWith("image/", ignoreCase = true)
        val isVideo = mimeType.startsWith("video/", ignoreCase = true)
        val collection = when {
            isImage -> MediaStore.Images.Media.EXTERNAL_CONTENT_URI
            isVideo -> MediaStore.Video.Media.EXTERNAL_CONTENT_URI
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q -> MediaStore.Downloads.EXTERNAL_CONTENT_URI
            else -> MediaStore.Files.getContentUri("external")
        }
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, fileName.ifBlank { "rokbot_media_${System.currentTimeMillis()}" })
            put(MediaStore.MediaColumns.MIME_TYPE, mimeType.ifBlank { "application/octet-stream" })
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                val relDir = when {
                    isImage -> "${Environment.DIRECTORY_PICTURES}/RokBot"
                    isVideo -> "${Environment.DIRECTORY_MOVIES}/RokBot"
                    else -> "${Environment.DIRECTORY_DOWNLOADS}/RokBot"
                }
                put(MediaStore.MediaColumns.RELATIVE_PATH, relDir)
            }
        }
        val resolver = context.contentResolver
        val uri = resolver.insert(collection, values) ?: return@runCatching false
        try {
            val out = resolver.openOutputStream(uri) ?: run {
                runCatching { resolver.delete(uri, null, null) }
                return@runCatching false
            }
            out.use { writer(it) }
            true
        } catch (err: Throwable) {
            runCatching { resolver.delete(uri, null, null) }
            throw err
        }
    }.getOrDefault(false)
}

/** Saves image/video/file bytes to Android MediaStore (`Pictures/RokBot` or `Downloads/RokBot`). */
suspend fun saveMediaBytesToDevice(
    context: Context,
    bytes: ByteArray,
    fileName: String,
    mimeType: String
): Boolean = saveMediaToDeviceWithWriter(context, fileName, mimeType) { out ->
    out.write(bytes)
    out.flush()
}

/** Streams a local [file] directly into Android MediaStore (`Pictures/RokBot` or `Downloads/RokBot`) without full-file buffering. */
suspend fun saveMediaFileToDevice(
    context: Context,
    file: File,
    fileName: String,
    mimeType: String
): Boolean = withContext(Dispatchers.IO) {
    if (!file.exists() || !file.isFile || !file.canRead()) return@withContext false
    saveMediaToDeviceWithWriter(context, fileName, mimeType) { out ->
        FileInputStream(file).use { input ->
            val buf = ByteArray(64 * 1024)
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                if (n > 0) out.write(buf, 0, n)
            }
            out.flush()
        }
    }
}

internal const val USER_MESSAGE_COLLAPSE_MAX_LINES = 10

internal fun shouldCollapseUserMessage(
    text: String,
    maxLines: Int = USER_MESSAGE_COLLAPSE_MAX_LINES
): Boolean {
    if (text.isBlank()) return false
    val lines = text.lines()
    if (lines.size > maxLines) return true
    val estimatedWrappedLines = lines.sumOf { line ->
        maxOf(1, (line.length + 39) / 40)
    }
    return estimatedWrappedLines > maxLines
}

internal fun collapseUserMessagePreview(
    text: String,
    maxLines: Int = USER_MESSAGE_COLLAPSE_MAX_LINES
): String {
    val lines = text.lines()
    if (lines.size > maxLines) {
        return lines.take(maxLines).joinToString("\n").trimEnd() + "…"
    }
    val maxChars = maxLines * 40
    return if (text.length > maxChars) text.take(maxChars).trimEnd() + "…" else text
}

@Composable
internal fun CollapsibleUserMessage(
    entryId: String,
    displayContent: String,
    textColor: Color,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    findQuery: String,
    isActiveFindEntry: Boolean,
    activeOccurrenceIndex: Int,
    onClickBotChip: ((AgentSummary) -> Unit)? = null
) {
    val haptics = rememberRokBotHaptics()
    val collapsible = remember(displayContent) { shouldCollapseUserMessage(displayContent) }
    var expanded by remember(entryId) { mutableStateOf(false) }
    var userToggled by remember(entryId) { mutableStateOf(false) }
    val renderedText = remember(displayContent, collapsible, expanded, findQuery) {
        if (!collapsible || expanded || findQuery.isNotBlank()) displayContent
        else collapseUserMessagePreview(displayContent)
    }
    Column(
        modifier = if (collapsible && userToggled) Modifier.animateContentSize(animationSpec = tween(220)) else Modifier
    ) {
        SandRichInlineText(
            raw = renderedText,
            style = SandChatType.body(textColor),
            textColor = textColor,
            allAgents = allAgents,
            gatewayUrl = gatewayUrl,
            findQuery = findQuery,
            isActiveFindEntry = isActiveFindEntry,
            activeOccurrenceIndex = activeOccurrenceIndex,
            onClickBotChip = onClickBotChip,
            isUserBubble = true
        )
        if (collapsible && findQuery.isBlank()) {
            Spacer(Modifier.height(4.dp))
            Text(
                text = if (expanded) tr("收起", "Show less") else tr("展开全部", "Show more"),
                color = textColor.copy(alpha = 0.78f),
                fontSize = 12.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier
                    .clickable {
                        haptics.detent()
                        userToggled = true
                        expanded = !expanded
                    }
                    .padding(vertical = 2.dp)
            )
        }
    }
}

private fun calculateSampleSize(opts: BitmapFactory.Options, maxDim: Int): Int {
    val rawMax = max(opts.outWidth, opts.outHeight)
    var sample = 1
    while (rawMax / sample > maxDim * 2) {
        sample *= 2
    }
    return sample
}

private fun decodeSampledBitmapFile(path: String, maxDim: Int): Bitmap? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(path, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    val opts = BitmapFactory.Options().apply {
        inSampleSize = calculateSampleSize(bounds, maxDim)
    }
    return BitmapFactory.decodeFile(path, opts)
}

private fun decodeSampledBitmapBytes(bytes: ByteArray, maxDim: Int): Bitmap? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
    val opts = BitmapFactory.Options().apply {
        inSampleSize = calculateSampleSize(bounds, maxDim)
    }
    return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)
}
