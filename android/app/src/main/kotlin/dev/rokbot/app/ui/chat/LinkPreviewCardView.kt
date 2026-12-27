package dev.rokbot.app.ui.chat

import android.content.Intent
import android.net.Uri
import android.util.Base64
import android.widget.Toast
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.Public
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.compose.AsyncImage
import dev.rokbot.app.data.model.LinkPreviewData
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.ShimmerBox
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.components.rokBotSoftShadow
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.launch

/**
 * In-memory LRU cache (64 entries, 24h TTL) for Host-proxied link previews so scrolling never
 * refetches or flickers.
 */
object LinkPreviewCache {
    private const val MAX_ENTRIES = 64
    private const val TTL_MS = 24L * 60L * 60L * 1000L

    private data class Entry(
        val data: LinkPreviewData?,
        val savedAtMs: Long,
        val failed: Boolean
    )

    private val lock = Any()
    private val map = object : LinkedHashMap<String, Entry>(MAX_ENTRIES, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Entry>?): Boolean {
            return size > MAX_ENTRIES
        }
    }

    fun get(url: String): Pair<Boolean, LinkPreviewData?> {
        val now = System.currentTimeMillis()
        synchronized(lock) {
            val e = map[url] ?: return false to null
            if (now - e.savedAtMs > TTL_MS) {
                map.remove(url)
                return false to null
            }
            return (!e.failed) to e.data
        }
    }

    fun hasEntry(url: String): Boolean {
        val now = System.currentTimeMillis()
        synchronized(lock) {
            val e = map[url] ?: return false
            if (now - e.savedAtMs > TTL_MS) {
                map.remove(url)
                return false
            }
            return true
        }
    }

    fun putSuccess(url: String, data: LinkPreviewData) {
        synchronized(lock) {
            map[url] = Entry(data = data, savedAtMs = System.currentTimeMillis(), failed = false)
        }
    }

    fun putFailure(url: String) {
        synchronized(lock) {
            map[url] = Entry(data = null, savedAtMs = System.currentTimeMillis(), failed = true)
        }
    }

    fun invalidate(url: String) {
        synchronized(lock) { map.remove(url) }
    }
}

private val FENCED_CODE_REGEX = Regex("(?s)(```.*?```|~~~.*?~~~)")
private val BARE_URL_LINE_REGEX = Regex("""^(https?://[^\s<>"'`]+)[.,;:!?。，！？]?$""", RegexOption.IGNORE_CASE)
private val ANGLE_URL_LINE_REGEX = Regex("""^<(https?://[^\s<>]+)>[.,;:!?。，！？]?$""", RegexOption.IGNORE_CASE)
private val SELF_MD_URL_LINE_REGEX = Regex("""^\[(https?://[^\s\]<>]+)\]\((https?://[^\s<>()]+)\)[.,;:!?。，！？]?$""", RegexOption.IGNORE_CASE)
private val LONE_MD_LINK_REGEX = Regex("""^\[[^\]\n]+\]\((https?://[^\s<>()]+)\)[.,;:!?。，！？]?$""", RegexOption.IGNORE_CASE)
private val MEDIA_EXT_REGEX = Regex("""\.(png|jpe?g|gif|webp|svg|mp4|mov|webm|mp3|wav)(\?.*)?$""", RegexOption.IGNORE_CASE)

private fun isPreviewableExternalUrl(raw: String): Boolean {
    if (raw.length < 10) return false
    if (MEDIA_EXT_REGEX.containsMatchIn(raw)) return false
    if (raw.contains("/canvas/", ignoreCase = true) || raw.contains("/canvases/", ignoreCase = true)) return false
    val host = runCatching { Uri.parse(raw).host.orEmpty().lowercase() }.getOrDefault("")
    if (host.isBlank() || host == "localhost" || host == "127.0.0.1" || host == "::1") return false
    if (host.startsWith("10.") || host.startsWith("192.168.") || host.startsWith("169.254.")) return false
    return true
}

/**
 * Extracts up to [maxCount] unique standalone external `http://` / `https://` URLs from [raw].
 *
 * Only standalone link lines (bare URL, `<URL>`, `[URL](URL)`) or a single lone markdown link
 * message (`[label](URL)`) are extracted. Inline links embedded inside prose sentences are
 * intentionally skipped so they never spawn unwanted preview cards.
 */
fun extractExternalUrls(raw: String, maxCount: Int = 3): List<String> {
    if (raw.isBlank() || (!raw.contains("http://", ignoreCase = true) && !raw.contains("https://", ignoreCase = true))) {
        return emptyList()
    }
    val stripped = raw.replace(FENCED_CODE_REGEX, " ")
    val whole = stripped.trim()
    val loneMd = LONE_MD_LINK_REGEX.matchEntire(whole)
    if (loneMd != null) {
        val candidate = loneMd.groupValues[1].trimEnd('.', ',', ';', ':', '!', '?', ')', ']', '}', '。', '，', '！', '？')
        return if (isPreviewableExternalUrl(candidate)) listOf(candidate) else emptyList()
    }

    val out = LinkedHashSet<String>()
    for (rawLine in stripped.lineSequence()) {
        val line = rawLine.trim()
        if (line.isEmpty()) continue
        val rawUrl = when {
            BARE_URL_LINE_REGEX.matches(line) -> BARE_URL_LINE_REGEX.matchEntire(line)!!.groupValues[1]
            ANGLE_URL_LINE_REGEX.matches(line) -> ANGLE_URL_LINE_REGEX.matchEntire(line)!!.groupValues[1]
            else -> {
                val selfMd = SELF_MD_URL_LINE_REGEX.matchEntire(line)
                if (selfMd != null && selfMd.groupValues[1] == selfMd.groupValues[2]) selfMd.groupValues[2] else null
            }
        } ?: continue
        val cleaned = rawUrl.trimEnd('.', ',', ';', ':', '!', '?', ')', ']', '}', '。', '，', '！', '？')
        if (isPreviewableExternalUrl(cleaned)) {
            out.add(cleaned)
            if (out.size >= maxCount) break
        }
    }
    return out.toList()
}

private sealed interface LinkPreviewLoadState {
    data object Idle : LinkPreviewLoadState
    data object Loading : LinkPreviewLoadState
    data class Loaded(val data: LinkPreviewData) : LinkPreviewLoadState
    data object Failed : LinkPreviewLoadState
}

/**
 * Renders up to 3 smooth-animating link preview cards (`RichLinkCardFace` / `LinkCardFace` /
 * `LinkLoadPromptFace`) via `repository.api.getLinkPreview` for finished messages.
 */
@Composable
fun MessageLinkPreviewsColumn(
    content: String,
    isStreaming: Boolean,
    repository: ChatRepository,
    modifier: Modifier = Modifier,
    fallbackToCompactUrl: Boolean = false
) {
    val urls = remember(content, isStreaming) {
        if (isStreaming) emptyList() else extractExternalUrls(content, maxCount = 3)
    }
    if (urls.isEmpty()) return

    Column(
        modifier = modifier
            .fillMaxWidth()
            .animateContentSize(spring(stiffness = Spring.StiffnessMediumLow)),
        verticalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        urls.forEach { url ->
            LinkPreviewCardView(
                url = url,
                repository = repository,
                fallbackToCompactUrl = fallbackToCompactUrl
            )
        }
    }
}

@Composable
fun LinkPreviewCardView(
    url: String,
    repository: ChatRepository,
    modifier: Modifier = Modifier,
    fallbackToCompactUrl: Boolean = false
) {
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val scope = rememberCoroutineScope()

    var loadState by remember(url) {
        val cached = if (LinkPreviewCache.hasEntry(url)) LinkPreviewCache.get(url) else null
        mutableStateOf<LinkPreviewLoadState>(
            when {
                cached == null -> LinkPreviewLoadState.Idle
                cached.first && cached.second != null -> LinkPreviewLoadState.Loaded(cached.second!!)
                else -> LinkPreviewLoadState.Failed
            }
        )
    }

    suspend fun fetchPreview(force: Boolean = false) {
        if (force) LinkPreviewCache.invalidate(url)
        loadState = LinkPreviewLoadState.Loading
        val res = runCatching { repository.api.getLinkPreview(url) }.getOrNull()
        val data = res?.preview?.takeIf {
            it.title.isNotBlank() || it.description.isNotBlank() || !it.imageDataUrl.isNullOrBlank()
        }
        if (data != null) {
            LinkPreviewCache.putSuccess(url, data)
            InlineFaviconCache.seedFromDataUrl(data.canonicalUrl.ifBlank { data.url.ifBlank { url } }, data.faviconDataUrl)
            loadState = LinkPreviewLoadState.Loaded(data)
        } else {
            LinkPreviewCache.putFailure(url)
            loadState = LinkPreviewLoadState.Failed
        }
    }

    LaunchedEffect(url) {
        if (loadState is LinkPreviewLoadState.Idle) {
            fetchPreview(force = false)
        }
    }

    fun openUrl(targetUrl: String) {
        runCatching {
            val intent = Intent(Intent.ACTION_VIEW, Uri.parse(targetUrl)).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
        }.onFailure {
            Toast.makeText(context, if (isZh) "无法打开链接" else "Unable to open link", Toast.LENGTH_SHORT).show()
        }
    }

    fun copyUrl(targetUrl: String) {
        copyToClipboard(context, targetUrl)
        Toast.makeText(context, if (isZh) "已复制链接" else "Link copied", Toast.LENGTH_SHORT).show()
    }

    val hostname = remember(url) {
        runCatching { Uri.parse(url).host?.removePrefix("www.").orEmpty() }.getOrDefault("").ifBlank { url }
    }

    Box(
        modifier = modifier
            .fillMaxWidth()
            .animateContentSize(spring(stiffness = Spring.StiffnessMediumLow))
    ) {
        when (val st = loadState) {
            is LinkPreviewLoadState.Loaded -> {
                val data = st.data
                val targetUrl = data.canonicalUrl.ifBlank { data.url.ifBlank { url } }
                if (!data.imageDataUrl.isNullOrBlank()) {
                    RichLinkCardFace(
                        data = data,
                        fallbackHost = hostname,
                        onOpen = { openUrl(targetUrl) },
                        onLongPress = { copyUrl(targetUrl) }
                    )
                } else {
                    LinkCardFace(
                        data = data,
                        fallbackHost = hostname,
                        onOpen = { openUrl(targetUrl) },
                        onLongPress = { copyUrl(targetUrl) }
                    )
                }
            }
            is LinkPreviewLoadState.Loading -> {
                LinkCompactLoadingFace(hostname = hostname)
            }
            is LinkPreviewLoadState.Failed -> {
                if (fallbackToCompactUrl) {
                    LinkCompactUrlFallbackFace(
                        hostname = hostname,
                        onClick = { openUrl(url) },
                        onLongPress = { copyUrl(url) }
                    )
                }
            }
            is LinkPreviewLoadState.Idle -> Unit
        }
    }
}

@Composable
private fun RichLinkCardFace(
    data: LinkPreviewData,
    fallbackHost: String,
    onOpen: () -> Unit,
    onLongPress: () -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    val heroModel = rememberDataUrlCoilModel(data.imageDataUrl)
    val pageUrl = data.canonicalUrl.ifBlank { data.url.ifBlank { fallbackHost } }
    val siteLabel = data.siteName.ifBlank { data.hostname.ifBlank { fallbackHost } }
    val interactionSource = remember { MutableInteractionSource() }
    val pressed by interactionSource.collectIsPressedAsState()

    val cardShape = SquircleShape(24.dp)
    Surface(
        shape = cardShape,
        color = colors.bgCard,
        border = BorderStroke(RokBotSize.border, colors.borderSubtle),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = Modifier
            .fillMaxWidth()
            .then(
                if (!colors.isDark) {
                    Modifier.rokBotSoftShadow(shapeRadiusDp = 24.dp, blurRadius = 22.dp, offsetY = 4.dp, alpha = 0.035f)
                } else {
                    Modifier
                }
            )
            .alpha(if (pressed) 0.60f else 1f)
            .clip(cardShape)
            .combinedClickable(
                interactionSource = interactionSource,
                indication = LocalIndication.current,
                onClick = onOpen,
                onLongClick = {
                    haptics.lightClick()
                    onLongPress()
                }
            )
    ) {
        Column(modifier = Modifier.fillMaxWidth()) {
            if (heroModel != null) {
                AsyncImage(
                    model = heroModel,
                    contentDescription = data.title,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier
                        .fillMaxWidth()
                        .aspectRatio(708f / 372f)
                        .background(colors.bgSurface2)
                )
            }
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp, vertical = 9.dp),
                verticalArrangement = Arrangement.spacedBy(3.dp)
            ) {
                if (data.title.isNotBlank()) {
                    Text(
                        text = data.title,
                        color = colors.textPrimary,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        lineHeight = 19.sp
                    )
                }
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    LinkCardFavicon(
                        faviconDataUrl = data.faviconDataUrl,
                        pageUrl = pageUrl,
                        iconSize = 14.dp,
                        cornerRadius = 3.dp,
                        fallbackTint = colors.textMuted,
                        fallbackIconSize = 13.dp
                    )
                    Text(
                        text = siteLabel,
                        color = colors.textSecondary,
                        fontSize = 13.sp,
                        lineHeight = 16.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f)
                    )
                }
            }
        }
    }
}

@Composable
private fun LinkCardFace(
    data: LinkPreviewData,
    fallbackHost: String,
    onOpen: () -> Unit,
    onLongPress: () -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    val pageUrl = data.canonicalUrl.ifBlank { data.url.ifBlank { fallbackHost } }
    val siteLabel = data.siteName.ifBlank { data.hostname.ifBlank { fallbackHost } }
    val interactionSource = remember { MutableInteractionSource() }
    val pressed by interactionSource.collectIsPressedAsState()

    val cardShape = SquircleShape(24.dp)
    Surface(
        shape = cardShape,
        color = colors.bgCard,
        border = BorderStroke(RokBotSize.border, colors.borderSubtle),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = Modifier
            .fillMaxWidth()
            .then(
                if (!colors.isDark) {
                    Modifier.rokBotSoftShadow(shapeRadiusDp = 24.dp, blurRadius = 22.dp, offsetY = 4.dp, alpha = 0.035f)
                } else {
                    Modifier
                }
            )
            .alpha(if (pressed) 0.60f else 1f)
            .clip(cardShape)
            .combinedClickable(
                interactionSource = interactionSource,
                indication = LocalIndication.current,
                onClick = onOpen,
                onLongClick = {
                    haptics.lightClick()
                    onLongPress()
                }
            )
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(14.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Box(
                modifier = Modifier
                    .size(44.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .background(colors.bgSurface2),
                contentAlignment = Alignment.Center
            ) {
                LinkCardFavicon(
                    faviconDataUrl = data.faviconDataUrl,
                    pageUrl = pageUrl,
                    iconSize = 44.dp,
                    cornerRadius = 8.dp,
                    fallbackTint = colors.textMuted,
                    fallbackIconSize = 20.dp
                )
            }
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = data.title.ifBlank { siteLabel },
                    color = colors.textPrimary,
                    fontSize = 15.5.sp,
                    lineHeight = 20.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis
                )
                Text(
                    text = siteLabel,
                    color = colors.textMuted,
                    fontSize = 13.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }
        }
    }
}

@Composable
private fun LinkCompactLoadingFace(hostname: String) {
    val colors = RokBotPalette
    val cardShape = SquircleShape(18.dp)
    Surface(
        shape = cardShape,
        color = colors.bgCard,
        border = BorderStroke(RokBotSize.border, colors.borderSubtle),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = Modifier.fillMaxWidth()
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 11.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            CircularProgressIndicator(
                modifier = Modifier.size(15.dp),
                strokeWidth = 1.8.dp,
                color = colors.textMuted
            )
            Text(
                text = hostname,
                color = colors.textMuted,
                fontSize = 13.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
        }
    }
}

@Composable
private fun LinkCompactUrlFallbackFace(
    hostname: String,
    onClick: () -> Unit,
    onLongPress: () -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    val interactionSource = remember { MutableInteractionSource() }
    val pressed by interactionSource.collectIsPressedAsState()
    val cardShape = SquircleShape(18.dp)
    Surface(
        shape = cardShape,
        color = colors.bgCard,
        border = BorderStroke(RokBotSize.border, colors.borderSubtle),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = Modifier
            .fillMaxWidth()
            .alpha(if (pressed) 0.65f else 1f)
            .clip(cardShape)
            .combinedClickable(
                interactionSource = interactionSource,
                indication = LocalIndication.current,
                onClick = onClick,
                onLongClick = {
                    haptics.lightClick()
                    onLongPress()
                }
            )
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 11.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            Icon(
                imageVector = Icons.Rounded.Public,
                contentDescription = null,
                tint = colors.textMuted,
                modifier = Modifier.size(15.dp)
            )
            Text(
                text = hostname,
                color = colors.textPrimary,
                fontSize = 13.5.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f)
            )
            Icon(
                imageVector = Icons.AutoMirrored.Rounded.KeyboardArrowRight,
                contentDescription = null,
                tint = colors.textMuted,
                modifier = Modifier.size(16.dp)
            )
        }
    }
}

@Composable
private fun LinkCardFavicon(
    faviconDataUrl: String?,
    pageUrl: String,
    iconSize: Dp,
    cornerRadius: Dp,
    fallbackTint: Color,
    fallbackIconSize: Dp
) {
    val decodedBitmap = remember(faviconDataUrl) {
        FaviconDecoder.decodeDataUrlToBitmap(faviconDataUrl)?.asImageBitmap()
    }
    val isRemoteUrl = remember(faviconDataUrl) {
        val raw = faviconDataUrl?.trim().orEmpty()
        raw.startsWith("http://", ignoreCase = true) || raw.startsWith("https://", ignoreCase = true)
    }
    var remoteFailed by remember(faviconDataUrl) { mutableStateOf(false) }

    val origin = remember(pageUrl) {
        runCatching {
            val u = Uri.parse(pageUrl)
            val sch = u.scheme?.lowercase().orEmpty()
            if ((sch == "http" || sch == "https") && !u.authority.isNullOrBlank()) "$sch://${u.authority}" else ""
        }.getOrDefault("")
    }
    var cachedFallback by remember(origin) { mutableStateOf(InlineFaviconCache.peek(origin)) }
    val needFallback = decodedBitmap == null && (!isRemoteUrl || remoteFailed)
    LaunchedEffect(needFallback, origin, pageUrl) {
        if (needFallback && origin.isNotBlank() && cachedFallback == null) {
            cachedFallback = InlineFaviconCache.fetch(origin, pageUrl, null)
        }
    }

    val shape = RoundedCornerShape(cornerRadius)
    when {
        decodedBitmap != null -> {
            Image(
                bitmap = decodedBitmap,
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier
                    .size(iconSize)
                    .clip(shape)
            )
        }
        isRemoteUrl && !remoteFailed -> {
            AsyncImage(
                model = faviconDataUrl,
                contentDescription = null,
                contentScale = ContentScale.Crop,
                onError = { remoteFailed = true },
                modifier = Modifier
                    .size(iconSize)
                    .clip(shape)
            )
        }
        cachedFallback != null -> {
            Image(
                bitmap = cachedFallback!!,
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier
                    .size(iconSize)
                    .clip(shape)
            )
        }
        else -> {
            Icon(
                imageVector = Icons.Rounded.Public,
                contentDescription = null,
                tint = fallbackTint,
                modifier = Modifier.size(fallbackIconSize)
            )
        }
    }
}

@Composable
private fun rememberDataUrlCoilModel(source: String?): Any? {
    return remember(source) {
        if (source.isNullOrBlank()) {
            null
        } else if (source.startsWith("data:") && source.contains(";base64,")) {
            val b64 = source.substringAfter(";base64,")
            runCatching { Base64.decode(b64, Base64.DEFAULT) }.getOrNull() ?: source
        } else {
            source
        }
    }
}
