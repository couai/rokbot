package dev.rokbot.app.ui.chat

import android.annotation.SuppressLint
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.util.LruCache
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.InlineTextContent
import androidx.compose.foundation.text.appendInlineContent
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.AutoAwesome
import androidx.compose.material.icons.rounded.ChatBubbleOutline
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.ExpandLess
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.Extension
import androidx.compose.material.icons.rounded.Forum
import androidx.compose.material.icons.rounded.Groups
import androidx.compose.material.icons.rounded.Language
import androidx.compose.material.icons.rounded.Link
import androidx.compose.material.icons.rounded.OpenInBrowser
import androidx.compose.material.icons.rounded.OpenInFull
import androidx.compose.material.icons.rounded.Psychology
import androidx.compose.material.icons.rounded.Share
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.snapshots.Snapshot
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toArgb
import androidx.compose.ui.input.nestedscroll.NestedScrollConnection
import androidx.compose.ui.input.nestedscroll.NestedScrollSource
import androidx.compose.ui.input.nestedscroll.nestedScroll
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.PointerEventTimeoutCancellationException
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.IntrinsicMeasurable
import androidx.compose.ui.layout.IntrinsicMeasureScope
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.Measurable
import androidx.compose.ui.layout.MeasurePolicy
import androidx.compose.ui.layout.MeasureResult
import androidx.compose.ui.layout.MeasureScope
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.UriHandler
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.Placeholder
import androidx.compose.ui.text.PlaceholderVerticalAlign
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.constrainHeight
import androidx.compose.ui.unit.constrainWidth
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.Velocity
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.roundToInt
import androidx.compose.ui.viewinterop.AndroidView
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import coil3.compose.AsyncImage
import dev.rokbot.app.PublicUrlValidator
import dev.rokbot.app.RokBotApp
import dev.rokbot.app.data.model.AgentSummary
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import dev.rokbot.app.data.model.PluginRuntimeResponse
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.components.AgentAvatar
import dev.rokbot.app.ui.components.resolveAvatarUrl
import dev.rokbot.app.ui.plugins.resolvePluginIcon
import dev.rokbot.app.ui.components.BotHues
import dev.rokbot.app.ui.components.RokBotHaptics
import dev.rokbot.app.ui.components.dampedSpring
import dev.rokbot.app.ui.components.holdBackSwipeWhileDragging
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.AvatarHelpers
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.RokBotSandTokens
import dev.rokbot.app.ui.theme.SandChatType
import dev.rokbot.app.ui.theme.SandDarkColors
import dev.rokbot.app.ui.theme.SandLightColors
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotMotion
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withTimeoutOrNull
import java.io.ByteArrayInputStream
import kotlin.math.abs
import kotlin.math.hypot

enum class TableAlign {
    LEFT, CENTER, RIGHT
}

@Immutable
data class AgentMentionEntry(
    val id: String,
    val name: String,
    val avatarUrl: String?,
    val avatarColor: String,
    val avatarShape: String,
    val avatarDataUrl: String? = null,
    val avatarVersion: String? = null
) {
    fun toSummary(): AgentSummary = AgentSummary(
        id = id,
        name = name,
        avatarUrl = avatarUrl,
        avatarDataUrl = avatarDataUrl,
        avatarVersion = avatarVersion,
        avatarColor = avatarColor,
        avatarShape = avatarShape
    )
}

@Immutable
data class AgentMentionLookup(
    val sortedByNameLen: List<AgentMentionEntry> = emptyList(),
    val byId: Map<String, AgentMentionEntry> = emptyMap(),
    val byNameLower: Map<String, AgentMentionEntry> = emptyMap(),
    val mentionDigest: Int = 0
) {
    fun findById(id: String): AgentMentionEntry? = byId[id]
    fun findByIdOrName(handle: String): AgentMentionEntry? {
        byId[handle]?.let { return it }
        val lower = handle.lowercase()
        byNameLower[lower]?.let { return it }
        return sortedByNameLen.firstOrNull {
            it.id.equals(handle, ignoreCase = true) || it.name.equals(handle, ignoreCase = true)
        }
    }

    companion object {
        val EMPTY = AgentMentionLookup()

        fun fromAgents(agents: List<AgentSummary>): AgentMentionLookup {
            if (agents.isEmpty()) return EMPTY
            val entries = agents.map { ag ->
                AgentMentionEntry(
                    id = ag.id,
                    name = ag.name,
                    avatarUrl = ag.avatarUrl,
                    avatarColor = ag.avatarColor,
                    avatarShape = ag.avatarShape,
                    avatarDataUrl = ag.avatarDataUrl,
                    avatarVersion = ag.avatarVersion
                )
            }
            val sorted = entries.filter { it.name.isNotBlank() }.sortedByDescending { it.name.length }
            val idMap = HashMap<String, AgentMentionEntry>(entries.size * 2)
            val nameMap = HashMap<String, AgentMentionEntry>(entries.size * 2)
            for (entry in entries) {
                if (entry.id.isNotEmpty() && !idMap.containsKey(entry.id)) {
                    idMap[entry.id] = entry
                }
                val lowerName = entry.name.lowercase()
                if (lowerName.isNotEmpty() && !nameMap.containsKey(lowerName)) {
                    nameMap[lowerName] = entry
                }
            }
            var digest = sorted.size
            for (entry in sorted) {
                digest = 31 * digest + entry.id.hashCode()
                digest = 31 * digest + entry.name.hashCode()
                digest = 31 * digest + entry.avatarColor.hashCode()
            }
            return AgentMentionLookup(
                sortedByNameLen = sorted,
                byId = idMap,
                byNameLower = nameMap,
                mentionDigest = digest
            )
        }
    }
}

@Immutable
data class TaskItem(
    val checked: Boolean,
    val text: String,
    val indentLevel: Int = 0
)

@Immutable
sealed interface MarkdownBlock {
    @Immutable
    data class Prose(val markdown: String) : MarkdownBlock
    @Immutable
    data class CodeBlock(val lang: String, val code: String, val isClosed: Boolean) : MarkdownBlock
    @Immutable
    data class Table(
        val headers: List<String>,
        val alignments: List<TableAlign>,
        val rows: List<List<String>>,
        val explicitAlignments: List<Boolean> = emptyList()
    ) : MarkdownBlock
    @Immutable
    data class Blockquote(val lines: List<String>) : MarkdownBlock
    @Immutable
    data class TaskList(val items: List<TaskItem>) : MarkdownBlock
    @Immutable
    data class MathBlock(val expression: String) : MarkdownBlock
    @Immutable
    data class ThinkingBlock(val content: String, val isClosed: Boolean) : MarkdownBlock
    @Immutable
    data object ThematicBreak : MarkdownBlock
}

@Immutable
sealed interface ProseElement {
    @Immutable
    data class Heading(val level: Int, val text: String) : ProseElement
    @Immutable
    data class BulletItem(val indentLevel: Int, val text: String) : ProseElement
    @Immutable
    data class OrderedItem(val indentLevel: Int, val marker: String, val text: String) : ProseElement
    @Immutable
    data class Paragraph(val text: String) : ProseElement
}

@Immutable
sealed interface RichSegment {
    @Immutable
    data class BubbleBlocks(val blocks: List<MarkdownBlock>) : RichSegment
    @Immutable
    data class StandaloneTable(val table: MarkdownBlock.Table) : RichSegment
}

/** Shared lock toggled while user drags horizontally inside a TableCard so parent swipes yield. */
val LocalTableHorizontalDragLock = staticCompositionLocalOf<MutableState<Boolean>?> { null }

/** Optional in-app URL / deep-link router (`rokbot://`, `rokbot://`). Returns true if handled in-app. */
val LocalInAppLinkHandler = compositionLocalOf<((String) -> Boolean)?> { null }

/** Optional Host `/local/link-preview` fallback fetcher returning `faviconDataUrl` for inline link favicons. */
val LocalLinkFaviconFallbackFetcher = staticCompositionLocalOf<(suspend (String) -> String?)?> { null }

enum class MarkdownLinkKind {
    WEB,
    SKILL,
    BOT,
    MESSAGE_JUMP,
    MAILTO_TEL,
    IN_APP
}

data class MarkdownLinkTarget(
    val kind: MarkdownLinkKind,
    val url: String,
    val label: String
)

data class SkillLinkTarget(
    val agentId: String?,
    val skillId: String
)

data class PluginLinkTarget(
    val pluginId: String,
    val relativePath: String?,
    val queryParams: List<Pair<String, String>> = emptyList(),
    val fragment: String? = null
)

@Immutable
data class ActivePluginDeepLinkRule(
    val pluginId: String,
    val pathPrefix: String,
    val titleZh: String,
    val titleEn: String,
    val icon: String? = null,
    val openMode: String = "panel",
    val workbenchTabId: String? = null
) {
    fun resolveTitle(isZh: Boolean): String =
        if (isZh) titleZh.ifBlank { titleEn.ifBlank { pluginId } }
        else titleEn.ifBlank { titleZh.ifBlank { pluginId } }
}

data class ResolvedPluginDeepLink(
    val target: PluginLinkTarget,
    val rule: ActivePluginDeepLinkRule
)

/** Active plugin deep-link rules from Host `/local/plugins/runtime` (hot-pluggable, zero hardcoded plugin IDs). */
val LocalActivePluginDeepLinks = staticCompositionLocalOf<List<ActivePluginDeepLinkRule>> { emptyList() }

/** Hoisted mention lookup provided once per chat screen to avoid rebuilding per paragraph/cell. */
val LocalAgentMentionLookup = staticCompositionLocalOf<AgentMentionLookup?> { null }

/**
 * Defers expensive WebView inflation while the chat LazyColumn is actively scrolling.
 * Returns `true` immediately when the list is idle, or waits until scroll settles + [settleMs].
 */
@Composable
fun rememberScrollSettledWebViewReady(key: Any, settleMs: Long = 140L): Boolean {
    val scrollSignal = LocalChatScrollSignal.current
    var ready by remember(key) {
        mutableStateOf(!scrollSignal.isScrolling)
    }
    LaunchedEffect(key) {
        if (!ready) {
            awaitChatScrollSettled(scrollSignal, settleMs = settleMs)
            ready = true
        }
    }
    return ready
}

/** Optional parent handler for link long-press action sheets. */
val LocalLinkLongPressHandler = staticCompositionLocalOf<((MarkdownLinkTarget) -> Unit)?> { null }

/** Shared flag set while a link long-press gesture is active so the message bubble does not lift. */
val LocalSuppressBubbleLongPress = staticCompositionLocalOf<MutableState<Boolean>?> { null }

private const val ROK_LINK_META_TAG = "rok_link_meta"
internal const val ROK_LINK_TAP_TAG = "rok_link_tap"
private const val ROK_LINK_META_SEP = "\u0000"

private fun decodeLinkSegment(raw: String): String = runCatching {
    java.net.URLDecoder.decode(raw, java.nio.charset.StandardCharsets.UTF_8.name())
}.getOrDefault(raw)

/**
 * Pure JVM-testable parser for official skill / workflow links:
 * - `sand-workflow:<workflowId>`
 * - `sand-skill:<agentId>/<skillId>`
 * - `sand-skill:<skillId>`
 */
fun extractSkillLinkTarget(rawUrl: String): SkillLinkTarget? {
    val trimmed = rawUrl.trim()
    val lower = trimmed.lowercase(java.util.Locale.US)
    if (lower.startsWith("sand-workflow:")) {
        val rest = trimmed.substring("sand-workflow:".length).substringBefore('?').substringBefore('#').trim().trim('/')
        if (rest.isEmpty()) return null
        val decoded = decodeLinkSegment(rest).trim()
        return if (decoded.isNotEmpty() && !decoded.contains("..")) SkillLinkTarget(agentId = null, skillId = decoded) else null
    }
    if (lower.startsWith("sand-skill:")) {
        val rest = trimmed.substring("sand-skill:".length).substringBefore('?').substringBefore('#').trim().trim('/')
        if (rest.isEmpty()) return null
        val parts = rest.split('/').filter { it.isNotBlank() }
        return when {
            parts.size >= 2 -> {
                val aid = decodeLinkSegment(parts[0]).trim()
                val sid = decodeLinkSegment(parts.drop(1).joinToString("/")).trim()
                if (aid.isNotEmpty() && sid.isNotEmpty() && !aid.contains("..") && !sid.contains("..")) {
                    SkillLinkTarget(agentId = aid, skillId = sid)
                } else null
            }
            parts.size == 1 -> {
                val sid = decodeLinkSegment(parts[0]).trim()
                if (sid.isNotEmpty() && !sid.contains("..")) SkillLinkTarget(agentId = null, skillId = sid) else null
            }
            else -> null
        }
    }
    return null
}

/** Pure JVM-testable parser for `sand-msg:<entryId>` message jump links. */
fun extractSandMessageId(rawUrl: String): String? {
    val trimmed = rawUrl.trim()
    if (!trimmed.lowercase(java.util.Locale.US).startsWith("sand-msg:")) return null
    val rest = trimmed.substring("sand-msg:".length).substringBefore('?').substringBefore('#').trim()
    if (rest.isEmpty()) return null
    val decoded = decodeLinkSegment(rest).trim()
    return decoded.takeIf { it.isNotEmpty() && !it.contains('/') && !it.contains("..") }
}

private fun isMailtoOrTelUrl(url: String): Boolean {
    val lower = url.trim().lowercase(java.util.Locale.US)
    return lower.startsWith("mailto:") || lower.startsWith("tel:")
}

private fun classifyMarkdownLinkKind(url: String): MarkdownLinkKind = when {
    extractAgentIdFromDeepLink(url) != null -> MarkdownLinkKind.BOT
    extractSkillLinkTarget(url) != null -> MarkdownLinkKind.SKILL
    extractSandMessageId(url) != null -> MarkdownLinkKind.MESSAGE_JUMP
    isMailtoOrTelUrl(url) -> MarkdownLinkKind.MAILTO_TEL
    isInAppDeepLinkUrl(url) -> MarkdownLinkKind.IN_APP
    else -> MarkdownLinkKind.WEB
}

private fun encodeLinkMeta(kind: MarkdownLinkKind, url: String, label: String): String =
    "${kind.name}$ROK_LINK_META_SEP${url.replace(ROK_LINK_META_SEP, "")}$ROK_LINK_META_SEP${label.replace(ROK_LINK_META_SEP, " ")}"

private fun decodeLinkMeta(encoded: String): MarkdownLinkTarget? {
    val parts = encoded.split(ROK_LINK_META_SEP, limit = 3)
    if (parts.size < 3) return null
    val kind = runCatching { MarkdownLinkKind.valueOf(parts[0]) }.getOrNull() ?: return null
    val url = parts[1].trim()
    if (url.isEmpty()) return null
    return MarkdownLinkTarget(kind = kind, url = url, label = parts[2].ifBlank { url })
}

private val VALID_DEEP_LINK_AGENT_ID = Regex("^[A-Za-z0-9_.:-]{1,128}$")
private val DEEP_LINK_VERSION_SEG = Regex("^v\\d+$", RegexOption.IGNORE_CASE)

private fun extractUriQueryParam(rawQuery: String?, key: String): String? {
    if (rawQuery.isNullOrBlank()) return null
    for (pair in rawQuery.split('&')) {
        val eq = pair.indexOf('=')
        val k = if (eq >= 0) pair.substring(0, eq) else pair
        if (k != key) continue
        val rawVal = if (eq >= 0) pair.substring(eq + 1) else ""
        return runCatching {
            java.net.URLDecoder.decode(rawVal, java.nio.charset.StandardCharsets.UTF_8.name())
        }.getOrDefault(rawVal)
    }
    return null
}

/**
 * Extracts a target Bot agentId from in-app deep links using pure `java.net.URI`
 * (JVM-testable without Robolectric). Supports:
 * - `rokbot://`, `rokbot://`, `rokbot-local://`, `sand://`
 * - hosts `agent`, `chat`, `bot` (`/<id>`, `?id=<id>`, `?agentId=<id>`)
 * - host `app` with `/v<N>/(chat|agent|bot)` (`/<id>`, `?id=<id>`, `?agentId=<id>`)
 */
fun extractAgentIdFromDeepLink(rawUrl: String): String? {
    val trimmed = rawUrl.trim()
    if (trimmed.isEmpty()) return null
    val uri = runCatching { java.net.URI(trimmed) }.getOrNull() ?: return null
    val scheme = uri.scheme?.lowercase(java.util.Locale.US) ?: return null
    if (scheme !in setOf("rokbot", "rokbot-local", "sand")) return null
    val host = uri.host?.lowercase(java.util.Locale.US).orEmpty()
    val pathSegs = uri.path.orEmpty().split('/').filter { it.isNotBlank() }
    val rawQuery = uri.rawQuery
    val candidate = when {
        host in setOf("agent", "chat", "bot") -> {
            pathSegs.firstOrNull()
                ?: extractUriQueryParam(rawQuery, "id")
                ?: extractUriQueryParam(rawQuery, "agentId")
        }
        host == "app" &&
            pathSegs.size >= 2 &&
            DEEP_LINK_VERSION_SEG.matches(pathSegs[0]) &&
            pathSegs[1].lowercase(java.util.Locale.US) in setOf("chat", "agent", "bot") -> {
            pathSegs.getOrNull(2)
                ?: extractUriQueryParam(rawQuery, "id")
                ?: extractUriQueryParam(rawQuery, "agentId")
        }
        else -> null
    }
    val clean = candidate?.trim() ?: return null
    if (clean.isBlank() || clean.contains("..") || !VALID_DEEP_LINK_AGENT_ID.matches(clean)) return null
    return clean
}

private val VALID_PLUGIN_LINK_ID = Regex("^[A-Za-z0-9._-]{1,128}$")

private fun encodeLinkSegment(raw: String): String = runCatching {
    java.net.URLEncoder.encode(raw, java.nio.charset.StandardCharsets.UTF_8.name()).replace("+", "%20")
}.getOrDefault(raw)

private fun encodeQueryComponent(raw: String): String = runCatching {
    java.net.URLEncoder.encode(raw, java.nio.charset.StandardCharsets.UTF_8.name()).replace("+", "%20")
}.getOrDefault(raw)

private fun parseQueryPairs(rawQuery: String?): List<Pair<String, String>> {
    if (rawQuery.isNullOrBlank()) return emptyList()
    val out = ArrayList<Pair<String, String>>()
    for (pair in rawQuery.split('&')) {
        if (pair.isEmpty()) continue
        val eq = pair.indexOf('=')
        val rawKey = if (eq >= 0) pair.substring(0, eq) else pair
        val rawVal = if (eq >= 0) pair.substring(eq + 1) else ""
        val key = decodeLinkSegment(rawKey)
        if (key.isEmpty()) continue
        out.add(key to decodeLinkSegment(rawVal))
    }
    return out
}

/**
 * Pure JVM-testable validator for safe Host-relative paths starting with a single `/`
 * (e.g. `/plugins/agy-remote/c/<id>`, `/plugins/agy-remote/?project=<id>`, `/canvas/app/<id>`).
 * Rejects protocol-relative URLs (`//...`), backslashes, whitespace/control chars, and `..` traversal.
 */
fun isHostRelativeUrl(url: String): Boolean {
    val trimmed = url.trim()
    if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return false
    if (trimmed.contains('\\') || trimmed.any { it.isWhitespace() || it.isISOControl() }) return false
    val pathOnly = trimmed.substringBefore('?').substringBefore('#')
    val segments = pathOnly.split('/')
    for (seg in segments) {
        if (seg.isEmpty()) continue
        val decoded = decodeLinkSegment(seg)
        if (decoded == ".." || decoded.contains('\\') || decoded.contains('/')) return false
    }
    return true
}

private fun normalizeScopedPluginPrefix(rawPrefix: String?, pluginId: String): String? {
    val trimmed = rawPrefix?.trim().orEmpty()
    val cleanId = pluginId.trim()
    if (trimmed.isEmpty() || cleanId.isEmpty() || !VALID_PLUGIN_LINK_ID.matches(cleanId)) return null
    if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return null
    if (trimmed.contains('\\') || trimmed.contains('?') || trimmed.contains('#') ||
        trimmed.any { it.isWhitespace() || it.isISOControl() }
    ) return null
    val normalized = trimmed.trimEnd('/')
    val segs = normalized.split('/').filter { it.isNotEmpty() }
    for (seg in segs) {
        val dec = decodeLinkSegment(seg)
        if (dec == ".." || dec == "." || dec.contains('\\') || dec.contains('/')) return null
    }
    val allowedNamespaces = listOf(
        "/plugins/$cleanId",
        "/plugin-ui/$cleanId",
        "/local/plugins/$cleanId/ui"
    )
    return if (allowedNamespaces.any { ns -> normalized == ns || normalized.startsWith("$ns/") }) {
        normalized
    } else null
}

/**
 * Pure JVM-testable builder of active plugin deep-link rules from Host `/local/plugins/runtime`.
 * - Primary source: `runtime.deepLinks` (manifest-declared or Host-derived for enabled plugins only).
 * - Backwards-compatible fallback for older Hosts that do not emit `deepLinks`: derives rules from
 *   enabled `runtime.workbenchTabs` (`uiPath` / `entryUrl`) and `runtime.plugins` (`enabled && hasUi`).
 * - Zero hardcoded plugin IDs: disabling or uninstalling a plugin removes its rules immediately.
 */
fun buildActivePluginDeepLinkRules(runtime: PluginRuntimeResponse?): List<ActivePluginDeepLinkRule> {
    if (runtime == null) return emptyList()
    val out = ArrayList<ActivePluginDeepLinkRule>()
    val seen = HashSet<String>()

    fun addRule(
        pluginId: String,
        rawPrefix: String?,
        titleZh: String,
        titleEn: String,
        icon: String?,
        openMode: String,
        workbenchTabId: String?
    ) {
        val norm = normalizeScopedPluginPrefix(rawPrefix, pluginId) ?: return
        val key = "$pluginId::$norm"
        if (!seen.add(key)) return
        out.add(
            ActivePluginDeepLinkRule(
                pluginId = pluginId,
                pathPrefix = norm,
                titleZh = titleZh.ifBlank { titleEn.ifBlank { pluginId } },
                titleEn = titleEn.ifBlank { titleZh.ifBlank { pluginId } },
                icon = icon,
                openMode = openMode,
                workbenchTabId = workbenchTabId
            )
        )
    }

    if (runtime.deepLinks.isNotEmpty()) {
        for (dl in runtime.deepLinks) {
            val id = dl.pluginId.trim()
            if (id.isEmpty()) continue
            val tZh = dl.title?.zh?.takeIf { it.isNotBlank() }
                ?: dl.pluginName.zh.takeIf { it.isNotBlank() }
                ?: dl.title?.en?.takeIf { it.isNotBlank() }
                ?: dl.pluginName.en.ifBlank { id }
            val tEn = dl.title?.en?.takeIf { it.isNotBlank() }
                ?: dl.pluginName.en.takeIf { it.isNotBlank() }
                ?: tZh
            addRule(
                pluginId = id,
                rawPrefix = dl.pathPrefix,
                titleZh = tZh,
                titleEn = tEn,
                icon = dl.icon,
                openMode = dl.openMode.ifBlank { "panel" },
                workbenchTabId = dl.workbenchTabId
            )
        }
    } else {
        for (tab in runtime.workbenchTabs) {
            val id = tab.pluginId.trim()
            val rawPath = tab.uiPath?.takeIf { it.isNotBlank() } ?: tab.entryUrl
            if (id.isEmpty() || rawPath.isNullOrBlank()) continue
            val tZh = tab.title.zh.ifBlank { tab.pluginName.zh.ifBlank { tab.title.en.ifBlank { id } } }
            val tEn = tab.title.en.ifBlank { tab.pluginName.en.ifBlank { tZh } }
            addRule(
                pluginId = id,
                rawPrefix = rawPath,
                titleZh = tZh,
                titleEn = tEn,
                icon = tab.icon,
                openMode = "workbench",
                workbenchTabId = tab.id.takeIf { it.isNotBlank() }
            )
        }
        for (plugin in runtime.plugins) {
            if (!plugin.enabled || !plugin.hasUi) continue
            val id = plugin.id.trim()
            if (id.isEmpty()) continue
            val tZh = plugin.nameI18n.zh.ifBlank { plugin.name.ifBlank { id } }
            val tEn = plugin.nameI18n.en.ifBlank { plugin.name.ifBlank { tZh } }
            addRule(
                pluginId = id,
                rawPrefix = "/plugin-ui/$id",
                titleZh = tZh,
                titleEn = tEn,
                icon = plugin.icon,
                openMode = "panel",
                workbenchTabId = null
            )
        }
    }

    out.sortByDescending { it.pathPrefix.length }
    return out
}

private val PLUGIN_RELATIVE_PATH_REGEX = Regex(
    "^/(?:plugins/[^/\\s?#]+|plugin-ui/[^/\\s?#]+|local/plugins/[^/\\s?#]+/ui)(?:/|$|[?#])",
    RegexOption.IGNORE_CASE
)
private val PLUGIN_SCHEME_URL_REGEX = Regex(
    "^(?:rokbot|rokbot-local|grokbot|sand)://plugins(?:/|$|[?#])",
    RegexOption.IGNORE_CASE
)

/** Returns true if the URL belongs to any plugin-scoped path or custom plugin deep-link scheme. */
fun isPluginScopedUrl(rawUrl: String): Boolean {
    val trimmed = rawUrl.trim()
    if (trimmed.isEmpty()) return false
    return if (trimmed.startsWith("/")) {
        PLUGIN_RELATIVE_PATH_REGEX.containsMatchIn(trimmed)
    } else {
        PLUGIN_SCHEME_URL_REGEX.containsMatchIn(trimmed)
    }
}

/**
 * Pure JVM-testable generic parser for plugin links (zero hardcoded plugin IDs):
 * - `/plugins/<pluginId>[/<subpath>][?<query>][#<fragment>]`
 * - `/plugin-ui/<pluginId>[/<subpath>][?<query>][#<fragment>]`
 * - `/local/plugins/<pluginId>/ui[/<subpath>][?<query>][#<fragment>]`
 * - `rokbot://plugins/<pluginId>[/<subpath>][?<query>][#<fragment>]` (and `rokbot-local://`, `sand://`, `grokbot://`)
 */
fun parsePluginLinkTarget(rawUrl: String): PluginLinkTarget? {
    val trimmed = rawUrl.trim()
    if (trimmed.isEmpty()) return null

    if (trimmed.startsWith("/")) {
        if (!isHostRelativeUrl(trimmed)) return null
        val beforeHash = trimmed.substringBefore('#')
        val fragment = if (trimmed.contains('#')) trimmed.substringAfter('#').takeIf { it.isNotEmpty() } else null
        val rawPath = beforeHash.substringBefore('?')
        val rawQuery = if (beforeHash.contains('?')) beforeHash.substringAfter('?') else null
        val rawSegs = rawPath.split('/').filter { it.isNotEmpty() }
        val decodedSegs = rawSegs.map(::decodeLinkSegment)
        if (decodedSegs.size < 2) return null

        val pluginId: String
        val normalizedPath: String
        when {
            decodedSegs[0] == "plugins" -> {
                pluginId = decodedSegs[1].trim()
                normalizedPath = if (rawSegs.size == 2 && !rawPath.endsWith("/")) "$rawPath/" else rawPath
            }
            decodedSegs[0] == "plugin-ui" -> {
                pluginId = decodedSegs[1].trim()
                normalizedPath = if (rawSegs.size == 2 && !rawPath.endsWith("/")) "$rawPath/" else rawPath
            }
            decodedSegs.size >= 4 &&
                decodedSegs[0] == "local" &&
                decodedSegs[1] == "plugins" &&
                decodedSegs[3] == "ui" -> {
                pluginId = decodedSegs[2].trim()
                normalizedPath = rawPath
            }
            else -> return null
        }
        if (pluginId.isBlank() || !VALID_PLUGIN_LINK_ID.matches(pluginId)) return null
        return PluginLinkTarget(
            pluginId = pluginId,
            relativePath = normalizedPath,
            queryParams = parseQueryPairs(rawQuery),
            fragment = fragment
        )
    }

    val uri = runCatching { java.net.URI(trimmed) }.getOrNull() ?: return null
    val scheme = uri.scheme?.lowercase(java.util.Locale.US) ?: return null
    if (scheme !in setOf("rokbot", "rokbot-local", "sand", "grokbot")) return null
    val host = uri.host?.lowercase(java.util.Locale.US).orEmpty()
    if (host != "plugins") return null
    val rawSegs = uri.rawPath.orEmpty().split('/').filter { it.isNotEmpty() }
    val decodedSegs = rawSegs.map(::decodeLinkSegment)
    if (decodedSegs.isEmpty() || decodedSegs.any { it == ".." || it.contains('\\') || it.contains('/') }) return null
    val pluginId = decodedSegs.first().trim()
    if (pluginId.isBlank() || !VALID_PLUGIN_LINK_ID.matches(pluginId)) return null
    val restSegs = decodedSegs.drop(1)
    val queryPairs = parseQueryPairs(uri.rawQuery)
    val fragment = uri.rawFragment?.takeIf { it.isNotEmpty() }
    val convFromQuery = queryPairs.firstOrNull { it.first == "c" || it.first == "conversationId" }?.second?.trim()?.takeIf { it.isNotEmpty() }
    val filteredQuery = queryPairs.filterNot { it.first == "c" || it.first == "conversationId" }
    val relativePath = when {
        restSegs.isNotEmpty() ->
            "/plugins/${encodeLinkSegment(pluginId)}/${restSegs.joinToString("/") { encodeLinkSegment(it) }}"
        convFromQuery != null ->
            "/plugins/${encodeLinkSegment(pluginId)}/c/${encodeLinkSegment(convFromQuery)}"
        else -> null
    }
    return PluginLinkTarget(
        pluginId = pluginId,
        relativePath = relativePath,
        queryParams = filteredQuery,
        fragment = fragment
    )
}

/**
 * Matches a candidate URL strictly against currently enabled plugins' declared/derived rules.
 * Returns `null` when the plugin is disabled, uninstalled, or does not claim that route prefix.
 */
fun resolveActivePluginDeepLink(
    rawUrl: String,
    rules: List<ActivePluginDeepLinkRule>
): ResolvedPluginDeepLink? {
    if (rules.isEmpty()) return null
    val target = parsePluginLinkTarget(rawUrl) ?: return null
    val trimmed = rawUrl.trim()
    if (trimmed.startsWith("/")) {
        val cleanPath = target.relativePath.orEmpty().trimEnd('/')
        val rule = rules.firstOrNull { r ->
            r.pluginId == target.pluginId &&
                (cleanPath == r.pathPrefix || cleanPath.startsWith("${r.pathPrefix}/"))
        } ?: return null
        return ResolvedPluginDeepLink(target = target, rule = rule)
    }

    val rule = rules.firstOrNull { it.pluginId == target.pluginId } ?: return null
    val effectiveTarget = if (target.relativePath.isNullOrBlank()) {
        target.copy(relativePath = "${rule.pathPrefix}/")
    } else if (!target.relativePath.trimEnd('/').let { it == rule.pathPrefix || it.startsWith("${rule.pathPrefix}/") }) {
        val tail = target.relativePath.removePrefix("/plugins/${encodeLinkSegment(target.pluginId)}")
        target.copy(relativePath = "${rule.pathPrefix}${if (tail.startsWith("/")) tail else "/$tail"}")
    } else {
        target
    }
    return ResolvedPluginDeepLink(target = effectiveTarget, rule = rule)
}

private val BARE_PLUGIN_PATH_REGEX = Regex(
    """/(?:plugins|plugin-ui)/[A-Za-z0-9._-]+(?:/[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]*[A-Za-z0-9/_~%-])?|/local/plugins/[A-Za-z0-9._-]+/ui(?:/[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]*[A-Za-z0-9/_~%-])?"""
)

private val PLUGIN_CONVERSATION_SEG_REGEX = Regex("""/c/([A-Za-z0-9_-]{6,})""")

fun formatFriendlyPluginLinkLabel(
    resolved: ResolvedPluginDeepLink,
    rawUrl: String,
    isZh: Boolean
): String {
    val base = resolved.rule.resolveTitle(isZh).ifBlank {
        when (resolved.rule.pluginId) {
            "agy-remote" -> if (isZh) "反重力远程" else "Antigravity Remote"
            "coding-workbench" -> if (isZh) "编码工作台" else "Coding Workbench"
            else -> resolved.rule.pluginId
        }
    }
    val convId = PLUGIN_CONVERSATION_SEG_REGEX.find(rawUrl)?.groupValues?.getOrNull(1)
    return if (!convId.isNullOrBlank()) "$base · ${convId.take(8)}" else base
}

/**
 * Pure JVM-testable URL builder for opening an in-app plugin WebView panel.
 * Completely generic across all plugins: preserves exact subpaths (e.g. `/c/<id>`) and query
 * parameters (e.g. `?project=<id>`, `?machine=<id>`), while attaching `theme`, `lang`, and `ticket`.
 */
fun buildPluginPanelUrl(
    gatewayBaseUrl: String,
    resolved: ResolvedPluginDeepLink,
    ticket: String?,
    ticketUiUrl: String?,
    theme: String,
    lang: String
): String {
    val target = resolved.target
    val rule = resolved.rule
    val cleanBase = gatewayBaseUrl.trim().trimEnd('/')
    val mergedParams = LinkedHashMap<String, String>()

    val chosenBaseWithPath: String = if (!target.relativePath.isNullOrBlank()) {
        val path = target.relativePath
        "$cleanBase${if (path.startsWith("/")) path else "/$path"}"
    } else if (!ticketUiUrl.isNullOrBlank()) {
        val trimmedUi = ticketUiUrl.trim()
        val beforeHash = trimmedUi.substringBefore('#')
        val pathPart = beforeHash.substringBefore('?')
        if (beforeHash.contains('?')) {
            for ((k, v) in parseQueryPairs(beforeHash.substringAfter('?'))) {
                mergedParams[k] = v
            }
        }
        if (pathPart.startsWith("http://", ignoreCase = true) || pathPart.startsWith("https://", ignoreCase = true)) {
            pathPart
        } else {
            "$cleanBase${if (pathPart.startsWith("/")) pathPart else "/$pathPart"}"
        }
    } else {
        "$cleanBase${rule.pathPrefix}/"
    }

    for ((k, v) in target.queryParams) {
        if (k == "ticket") continue
        mergedParams[k] = v
    }
    mergedParams.putIfAbsent("theme", theme)
    mergedParams.putIfAbsent("lang", lang)
    if (!ticket.isNullOrBlank() && !mergedParams.containsKey("ticket")) {
        mergedParams["ticket"] = ticket
    }

    val qs = mergedParams.entries.joinToString("&") { (k, v) ->
        "${encodeQueryComponent(k)}=${encodeQueryComponent(v)}"
    }
    return buildString {
        append(chosenBaseWithPath)
        if (qs.isNotEmpty()) {
            append(if (chosenBaseWithPath.contains('?')) '&' else '?')
            append(qs)
        }
        if (!target.fragment.isNullOrBlank()) {
            append('#')
            append(target.fragment)
        }
    }
}

fun isInAppDeepLinkUrl(url: String): Boolean {
    val trimmed = url.trim()
    val lower = trimmed.lowercase(java.util.Locale.US)
    return lower.startsWith("rokbot://") ||
        lower.startsWith("rokbot-local://") ||
        lower.startsWith("grokbot://") ||
        lower.startsWith("sand://") ||
        lower.startsWith("canvas://") ||
        lower.startsWith("sand-workflow:") ||
        lower.startsWith("sand-skill:") ||
        lower.startsWith("sand-msg:") ||
        isHostRelativeUrl(trimmed)
}

private val TASK_LINE_REGEX = Regex("^(\\s*)[-*+]\\s+\\[([ xX])]\\s+(.*)$")
private val THINK_OPEN_REGEX = Regex("^<(think|thinking|thought|reasoning)>\\s*(.*)$", RegexOption.IGNORE_CASE)
private val THINK_CLOSE_REGEX = Regex("</(think|thinking|thought|reasoning)>", RegexOption.IGNORE_CASE)
private val INLINE_MATH_REGEX = Regex("(?<![\\\\A-Za-z0-9_])\\$(?!\\s|\\$)([^\\n$]+?)(?<!\\\\|\\s|\\$)\\$(?![A-Za-z0-9_])")
private val INLINE_MATH_CURRENCY_REGEX = Regex("^[\\d.,\\s]+$")
private val INLINE_MATH_ENV_VAR_REGEX = Regex("^[A-Z][A-Z0-9_]*_[A-Z0-9_]+$")
private val INLINE_MATH_CJK_REGEX = Regex("[\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef]")
private val INLINE_MATH_LATEX_CMD_REGEX = Regex("\\\\[A-Za-z]+")

internal fun isLikelyInlineMathContent(inner: String): Boolean {
    val trimmed = inner.trim()
    if (trimmed.isEmpty()) return false
    if (INLINE_MATH_CURRENCY_REGEX.matches(trimmed)) return false
    if (INLINE_MATH_ENV_VAR_REGEX.matches(trimmed)) return false
    if (INLINE_MATH_CJK_REGEX.containsMatchIn(trimmed) && !INLINE_MATH_LATEX_CMD_REGEX.containsMatchIn(trimmed)) {
        return false
    }
    return true
}
private val HEADING_LINE_REGEX = Regex("^\\s{0,3}(#{1,6})\\s+(.*?)(?:\\s+#+)?\\s*$")
private val BULLET_LINE_REGEX = Regex("^(\\s*)[-*+]\\s+(.*)$")
private val ORDERED_LINE_REGEX = Regex("^(\\s*)(\\d{1,3}[.)])\\s+(.*)$")
internal val MD_LINK_REGEX = Regex(
    "\\[([^\\]\\n]{1,512})]\\(((?:(?:https?://|rokbot://|rokbot-local://|grokbot://|sand://|canvas://|sand-workflow:|sand-skill:|sand-msg:|mailto:|tel:)(?:[^)\\s(]|\\([^)\\s]{0,128}\\)){1,512}|/(?!/)(?:[^)\\s(]|\\([^)\\s]{0,128}\\)){0,512}))\\)",
    RegexOption.IGNORE_CASE
)
private val BARE_URL_REGEX = Regex("(https?://|rokbot://|rokbot-local://|grokbot://|sand://|canvas://|sand-workflow:|sand-skill:|sand-msg:)[^\\s<>\\[\\]\"']+", RegexOption.IGNORE_CASE)
private val MENTION_TOKEN_REGEX = Regex("@[\\p{L}\\p{N}_.\\-·]+")
private val NUMERIC_CELL_REGEX = Regex("^[+-]?[$€£¥]?\\s*\\d[\\d,]*(?:\\.\\d+)?%?\\s*$")
private val TABLE_SEPARATOR_CELL_REGEX = Regex("^:?-{2,}:?$")

internal fun trimBareUrlPunctuation(rawUrl: String): String {
    var out = rawUrl
    while (out.isNotEmpty()) {
        val last = out.last()
        if (last in charArrayOf('.', ',', ';', ':', '!', '?')) {
            out = out.dropLast(1)
        } else if (last == ')' && out.count { it == '(' } < out.count { it == ')' }) {
            out = out.dropLast(1)
        } else {
            break
        }
    }
    return out
}

fun extractDeepAndWebUrls(raw: String): List<String> {
    if (raw.isBlank()) return emptyList()
    val results = LinkedHashSet<String>()
    var i = 0
    while (i < raw.length) {
        val md = MD_LINK_REGEX.matchAt(raw, i)
        if (md != null) {
            results.add(md.groupValues[2])
            i = md.range.last + 1
            continue
        }
        val bare = BARE_URL_REGEX.matchAt(raw, i)
        if (bare != null) {
            val cleaned = trimBareUrlPunctuation(bare.value)
            if (cleaned.isNotEmpty()) results.add(cleaned)
            i += cleaned.length.coerceAtLeast(1)
            continue
        }
        i++
    }
    return results.toList()
}

object RokBotMarkdownParser {
    private const val MAX_CACHE_BLOCKS_LEN = 16_000
    private const val MAX_CACHE_PROSE_LEN = 8_000
    private class CachedEntry<T>(val source: String, val value: T)
    private val blocksCache = object : LruCache<String, CachedEntry<List<MarkdownBlock>>>(256) {}
    private val proseElementsCache = object : LruCache<String, CachedEntry<List<ProseElement>>>(512) {}

    fun parseBlocks(raw: String): List<MarkdownBlock> {
        val cacheKey = if (raw.length <= MAX_CACHE_BLOCKS_LEN) "${raw.length}:${raw.hashCode()}" else null
        if (cacheKey != null) {
            val hit = synchronized(blocksCache) { blocksCache.get(cacheKey) }
            if (hit != null && hit.source == raw) {
                return hit.value
            }
        }
        val parsed = parseBlocksUncached(raw)
        if (cacheKey != null) {
            synchronized(blocksCache) { blocksCache.put(cacheKey, CachedEntry(raw, parsed)) }
        }
        return parsed
    }

    private fun parseBlocksUncached(raw: String): List<MarkdownBlock> {
        val sanitized = TranscriptNormalizer.stripThinkingTags(raw)
        if (sanitized.isBlank()) return emptyList()
        val lines = sanitized.replace("\r\n", "\n").split('\n')
        val out = mutableListOf<MarkdownBlock>()
        val proseBuf = mutableListOf<String>()

        fun flushProse() {
            val text = proseBuf.joinToString("\n").trim('\n')
            if (text.isNotBlank()) {
                out.add(MarkdownBlock.Prose(text))
            }
            proseBuf.clear()
        }

        var i = 0
        while (i < lines.size) {
            val line = lines[i]
            val trimmed = line.trimStart()

            // 1. Fenced code block (``` or ~~~) — handles unclosed streaming fences!
            if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
                flushProse()
                val fenceChar = trimmed.first()
                val fenceLen = trimmed.takeWhile { it == fenceChar }.length.coerceAtLeast(3)
                val fencePrefix = fenceChar.toString().repeat(fenceLen)
                val lang = trimmed.drop(fenceLen).trim()
                val codeLines = mutableListOf<String>()
                var closed = false
                i++
                while (i < lines.size) {
                    val cur = lines[i]
                    if (cur.trimStart().startsWith(fencePrefix) && cur.trim().all { it == fenceChar }) {
                        closed = true
                        i++
                        break
                    }
                    codeLines.add(cur)
                    i++
                }
                out.add(MarkdownBlock.CodeBlock(lang = lang, code = codeLines.joinToString("\n"), isClosed = closed))
                continue
            }

            // 2. Strip <think> / <thinking> / <thought> / <reasoning> blocks (including streaming unclosed blocks)
            val thinkMatch = THINK_OPEN_REGEX.matchEntire(trimmed)
            if (thinkMatch != null) {
                flushProse()
                val tag = thinkMatch.groupValues[1].lowercase()
                val closeTag = "</$tag>"
                val afterOpen = thinkMatch.groupValues[2]
                val closeIdxSameLine = afterOpen.indexOf(closeTag, ignoreCase = true)
                if (closeIdxSameLine >= 0) {
                    val remainder = afterOpen.substring(closeIdxSameLine + closeTag.length).trim()
                    if (remainder.isNotEmpty()) {
                        proseBuf.add(remainder)
                    }
                    i++
                    continue
                }
                i++
                while (i < lines.size) {
                    val cur = lines[i]
                    val closeMatch = THINK_CLOSE_REGEX.find(cur)
                    if (closeMatch != null) {
                        val afterClose = cur.substring(closeMatch.range.last + 1).trim()
                        if (afterClose.isNotEmpty()) {
                            proseBuf.add(afterClose)
                        }
                        i++
                        break
                    }
                    i++
                }
                continue
            }

            // 3. Display Math block ($$ ... $$)
            if (trimmed.startsWith("$$")) {
                flushProse()
                val rest = trimmed.drop(2)
                val closeSameLine = rest.indexOf("$$")
                if (closeSameLine >= 0 && rest.isNotBlank()) {
                    out.add(MarkdownBlock.MathBlock(rest.substring(0, closeSameLine).trim()))
                    i++
                    continue
                }
                val mathLines = mutableListOf<String>()
                if (rest.isNotBlank()) mathLines.add(rest)
                i++
                while (i < lines.size) {
                    val cur = lines[i]
                    val curTrim = cur.trim()
                    if (curTrim.endsWith("$$")) {
                        val before = curTrim.dropLast(2).trim()
                        if (before.isNotBlank()) mathLines.add(before)
                        i++
                        break
                    }
                    mathLines.add(cur)
                    i++
                }
                val expr = mathLines.joinToString("\n").trim()
                if (expr.isNotEmpty()) {
                    out.add(MarkdownBlock.MathBlock(expr))
                }
                continue
            }

            // 4. Standalone Thematic Break (--- / *** / ___)
            if (isThematicBreak(trimmed)) {
                flushProse()
                out.add(MarkdownBlock.ThematicBreak)
                i++
                continue
            }

            // 5. GFM Table (header line with | followed by separator line |---|)
            if (i + 1 < lines.size && looksLikeTableRow(line) && isTableSeparator(lines[i + 1])) {
                flushProse()
                val headers = splitTableCells(line)
                val (alignments, explicitAlignments) = parseAlignmentsWithExplicit(lines[i + 1], headers.size)
                val rows = mutableListOf<List<String>>()
                i += 2
                while (i < lines.size && looksLikeTableRow(lines[i])) {
                    val rowCells = splitTableCells(lines[i])
                    if (rowCells.isNotEmpty()) {
                        rows.add(rowCells)
                    }
                    i++
                }
                out.add(
                    MarkdownBlock.Table(
                        headers = headers,
                        alignments = alignments,
                        rows = rows,
                        explicitAlignments = explicitAlignments
                    )
                )
                continue
            }

            // 6. Task checkbox list (- [ ] / - [x]) with nested indent
            if (TASK_LINE_REGEX.matches(line)) {
                flushProse()
                val tasks = mutableListOf<TaskItem>()
                while (i < lines.size) {
                    val m = TASK_LINE_REGEX.matchEntire(lines[i]) ?: break
                    val indent = (m.groupValues[1].length / 2).coerceIn(0, 4)
                    val checked = m.groupValues[2].equals("x", ignoreCase = true)
                    tasks.add(TaskItem(checked = checked, text = m.groupValues[3].trim(), indentLevel = indent))
                    i++
                }
                out.add(MarkdownBlock.TaskList(tasks))
                continue
            }

            // 7. Blockquote (> ...)
            if (trimmed.startsWith(">")) {
                flushProse()
                val quoteLines = mutableListOf<String>()
                while (i < lines.size) {
                    val qTrim = lines[i].trimStart()
                    if (!qTrim.startsWith(">")) break
                    quoteLines.add(qTrim.drop(1).removePrefix(" "))
                    i++
                }
                out.add(MarkdownBlock.Blockquote(quoteLines))
                continue
            }

            proseBuf.add(line)
            i++
        }
        flushProse()
        return out
    }

    /** Segments blocks so GFM tables render as standalone TableCards outside the text bubble. */
    fun segmentForBubbleAndTables(blocks: List<MarkdownBlock>): List<RichSegment> {
        if (blocks.isEmpty()) return emptyList()
        val out = mutableListOf<RichSegment>()
        val buf = mutableListOf<MarkdownBlock>()
        for (b in blocks) {
            if (b is MarkdownBlock.Table) {
                if (buf.isNotEmpty()) {
                    out.add(RichSegment.BubbleBlocks(buf.toList()))
                    buf.clear()
                }
                out.add(RichSegment.StandaloneTable(b))
            } else {
                buf.add(b)
            }
        }
        if (buf.isNotEmpty()) {
            out.add(RichSegment.BubbleBlocks(buf.toList()))
        }
        return out
    }

    /** Splits prose markdown into headings, bullet/ordered lists, and paragraphs so rich inline overlays never collapse structure. */
    fun parseProseElements(markdown: String): List<ProseElement> {
        if (markdown.isBlank()) return emptyList()
        val cacheKey = if (markdown.length <= MAX_CACHE_PROSE_LEN) "${markdown.length}:${markdown.hashCode()}" else null
        if (cacheKey != null) {
            val hit = synchronized(proseElementsCache) { proseElementsCache.get(cacheKey) }
            if (hit != null && hit.source == markdown) {
                return hit.value
            }
        }
        val parsed = parseProseElementsUncached(markdown)
        if (cacheKey != null) {
            synchronized(proseElementsCache) { proseElementsCache.put(cacheKey, CachedEntry(markdown, parsed)) }
        }
        return parsed
    }

    private fun parseProseElementsUncached(markdown: String): List<ProseElement> {
        if (markdown.isBlank()) return emptyList()
        val lines = markdown.replace("\r\n", "\n").split('\n')
        val out = mutableListOf<ProseElement>()
        val paraBuf = mutableListOf<String>()

        fun flushPara() {
            val text = paraBuf.joinToString("\n").trim('\n')
            if (text.isNotBlank()) {
                out.add(ProseElement.Paragraph(text))
            }
            paraBuf.clear()
        }

        for (line in lines) {
            if (line.isBlank()) {
                flushPara()
                continue
            }
            val hMatch = HEADING_LINE_REGEX.matchEntire(line)
            if (hMatch != null) {
                flushPara()
                val level = hMatch.groupValues[1].length.coerceIn(1, 6)
                out.add(ProseElement.Heading(level = level, text = hMatch.groupValues[2].trim()))
                continue
            }
            val bMatch = BULLET_LINE_REGEX.matchEntire(line)
            if (bMatch != null) {
                flushPara()
                val indent = (bMatch.groupValues[1].length / 2).coerceIn(0, 4)
                out.add(ProseElement.BulletItem(indentLevel = indent, text = bMatch.groupValues[2].trim()))
                continue
            }
            val oMatch = ORDERED_LINE_REGEX.matchEntire(line)
            if (oMatch != null) {
                flushPara()
                val indent = (oMatch.groupValues[1].length / 2).coerceIn(0, 4)
                out.add(ProseElement.OrderedItem(indentLevel = indent, marker = oMatch.groupValues[2], text = oMatch.groupValues[3].trim()))
                continue
            }
            paraBuf.add(line)
        }
        flushPara()
        return out
    }

    private fun isThematicBreak(trimmed: String): Boolean {
        if (trimmed.length < 3) return false
        val ch = trimmed.first()
        if (ch != '-' && ch != '*' && ch != '_') return false
        return trimmed.all { it == ch || it == ' ' } && trimmed.count { it == ch } >= 3
    }

    private fun looksLikeTableRow(line: String): Boolean {
        val t = line.trim()
        return t.contains('|') && t.count { it == '|' } >= 1 && !t.startsWith(">")
    }

    private fun isTableSeparator(line: String): Boolean {
        val t = line.trim()
        if (!t.contains('|') || !t.contains('-')) return false
        val cells = splitTableCells(t)
        if (cells.isEmpty()) return false
        return cells.all { cell ->
            val c = cell.trim()
            c.isNotEmpty() && c.matches(TABLE_SEPARATOR_CELL_REGEX)
        }
    }

    private fun splitTableCells(line: String): List<String> {
        var t = line.trim()
        if (t.startsWith("|")) t = t.drop(1)
        if (t.endsWith("|")) t = t.dropLast(1)
        return t.split('|').map { it.trim() }
    }

    private fun parseAlignmentsWithExplicit(sepLine: String, cols: Int): Pair<List<TableAlign>, List<Boolean>> {
        val cells = splitTableCells(sepLine)
        val aligns = mutableListOf<TableAlign>()
        val explicit = mutableListOf<Boolean>()
        for (idx in 0 until cols) {
            val raw = cells.getOrNull(idx)?.trim().orEmpty()
            val left = raw.startsWith(":")
            val right = raw.endsWith(":")
            explicit.add(left || right)
            aligns.add(
                when {
                    left && right -> TableAlign.CENTER
                    right -> TableAlign.RIGHT
                    else -> TableAlign.LEFT
                }
            )
        }
        return aligns to explicit
    }
}

@Composable
fun RokBotMarkdown(
    content: String,
    textColor: Color,
    isStreaming: Boolean = false,
    entryId: String = "",
    allAgents: List<AgentSummary> = emptyList(),
    gatewayUrl: String? = null,
    isGroupChat: Boolean = false,
    onClickBotChip: ((AgentSummary) -> Unit)? = null,
    compact: Boolean = false,
    modifier: Modifier = Modifier
) {
    val blocks = remember(content) { RokBotMarkdownParser.parseBlocks(content) }
    RokBotMarkdownBlocks(
        blocks = blocks,
        textColor = textColor,
        isStreaming = isStreaming,
        entryId = entryId,
        allAgents = allAgents,
        gatewayUrl = gatewayUrl,
        isGroupChat = isGroupChat,
        onClickBotChip = onClickBotChip,
        compact = compact,
        modifier = modifier
    )
}

internal fun computeProseElementTopSpacingDp(
    prev: ProseElement?,
    current: ProseElement,
    compact: Boolean = false
): Int {
    if (prev == null) return 0
    if (compact) {
        return when {
            current is ProseElement.Heading -> if (current.level <= 3) 10 else 8
            prev is ProseElement.Heading -> 4
            (prev is ProseElement.BulletItem && current is ProseElement.BulletItem) ||
                (prev is ProseElement.OrderedItem && current is ProseElement.OrderedItem) -> 3
            prev is ProseElement.Paragraph || current is ProseElement.Paragraph -> 8
            else -> 6
        }
    }
    return when {
        current is ProseElement.Heading -> if (current.level <= 3) 12 else 10
        prev is ProseElement.Heading -> 6
        (prev is ProseElement.BulletItem && current is ProseElement.BulletItem) ||
            (prev is ProseElement.OrderedItem && current is ProseElement.OrderedItem) -> 4
        prev is ProseElement.Paragraph || current is ProseElement.Paragraph -> 12
        else -> 8
    }
}

@Composable
fun RokBotMarkdownBlocks(
    blocks: List<MarkdownBlock>,
    textColor: Color,
    isStreaming: Boolean = false,
    entryId: String = "",
    allAgents: List<AgentSummary> = emptyList(),
    gatewayUrl: String? = null,
    isGroupChat: Boolean = false,
    onClickBotChip: ((AgentSummary) -> Unit)? = null,
    wrapContentWidth: Boolean = false,
    compact: Boolean = false,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val findHighlights = LocalChatFindHighlights.current
    val findQuery = findHighlights.query.trim()
    val isActiveFindEntry = entryId.isNotBlank() && findHighlights.activeEntryId == entryId
    val widthMod: Modifier = if (wrapContentWidth) Modifier else Modifier.fillMaxWidth()
    val bodyStyle = if (compact) {
        SandChatType.body(textColor).copy(fontSize = 13.5.sp, lineHeight = 20.sp)
    } else {
        SandChatType.body(textColor)
    }

    Column(
        modifier = if (wrapContentWidth) modifier else modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(if (compact) 8.dp else 10.dp)
    ) {
        blocks.forEachIndexed { idx, block ->
            val isLast = idx == blocks.lastIndex
            when (block) {
                is MarkdownBlock.Prose -> {
                    val proseText = block.markdown
                    val elements = remember(proseText) { RokBotMarkdownParser.parseProseElements(proseText) }
                    Column(modifier = widthMod) {
                        elements.forEachIndexed { elIdx, el ->
                            val prevEl = if (elIdx > 0) elements[elIdx - 1] else null
                            val topGap = computeProseElementTopSpacingDp(prevEl, el, compact = compact).dp
                            when (el) {
                                is ProseElement.Heading -> {
                                    val hStyle = if (compact) {
                                        when {
                                            el.level <= 3 -> SandChatType.h1ToH3(textColor).copy(fontSize = 15.5.sp, lineHeight = 21.sp)
                                            el.level == 4 -> SandChatType.h4(textColor).copy(fontSize = 14.5.sp, lineHeight = 20.sp)
                                            else -> SandChatType.h5ToH6(textColor).copy(fontSize = 13.5.sp, lineHeight = 19.sp)
                                        }
                                    } else {
                                        when {
                                            el.level <= 3 -> SandChatType.h1ToH3(textColor)
                                            el.level == 4 -> SandChatType.h4(textColor)
                                            else -> SandChatType.h5ToH6(textColor)
                                        }
                                    }
                                    SandRichInlineText(
                                        raw = el.text,
                                        style = hStyle,
                                        textColor = textColor,
                                        allAgents = allAgents,
                                        gatewayUrl = gatewayUrl,
                                        findQuery = findQuery,
                                        isActiveFindEntry = isActiveFindEntry,
                                        activeOccurrenceIndex = findHighlights.activeOccurrenceIndex,
                                        onClickBotChip = onClickBotChip,
                                        modifier = widthMod.padding(top = topGap)
                                    )
                                }
                                is ProseElement.BulletItem -> {
                                    Row(
                                        modifier = widthMod
                                            .padding(start = (el.indentLevel * 14).dp, top = topGap),
                                        verticalAlignment = Alignment.Top
                                    ) {
                                        Box(
                                            modifier = Modifier
                                                .padding(top = if (compact) 7.dp else 8.dp, end = 9.dp)
                                                .size(5.dp)
                                                .clip(CircleShape)
                                                .background(sand.textTertiary)
                                        )
                                        SandRichInlineText(
                                            raw = el.text,
                                            style = bodyStyle,
                                            textColor = textColor,
                                            allAgents = allAgents,
                                            gatewayUrl = gatewayUrl,
                                            findQuery = findQuery,
                                            isActiveFindEntry = isActiveFindEntry,
                                            activeOccurrenceIndex = findHighlights.activeOccurrenceIndex,
                                            onClickBotChip = onClickBotChip,
                                            modifier = Modifier.weight(1f, fill = !wrapContentWidth)
                                        )
                                    }
                                }
                                is ProseElement.OrderedItem -> {
                                    Row(
                                        modifier = widthMod
                                            .padding(start = (el.indentLevel * 14).dp, top = topGap),
                                        verticalAlignment = Alignment.Top
                                    ) {
                                        Text(
                                            text = el.marker,
                                            style = bodyStyle.copy(
                                                color = sand.textTertiary,
                                                fontSize = if (compact) 13.5.sp else 15.sp,
                                                fontFeatureSettings = "tnum"
                                            ),
                                            modifier = Modifier.padding(end = 8.dp)
                                        )
                                        SandRichInlineText(
                                            raw = el.text,
                                            style = bodyStyle,
                                            textColor = textColor,
                                            allAgents = allAgents,
                                            gatewayUrl = gatewayUrl,
                                            findQuery = findQuery,
                                            isActiveFindEntry = isActiveFindEntry,
                                            activeOccurrenceIndex = findHighlights.activeOccurrenceIndex,
                                            onClickBotChip = onClickBotChip,
                                            modifier = Modifier.weight(1f, fill = !wrapContentWidth)
                                        )
                                    }
                                }
                                is ProseElement.Paragraph -> {
                                    SandRichInlineText(
                                        raw = el.text,
                                        style = bodyStyle,
                                        textColor = textColor,
                                        allAgents = allAgents,
                                        gatewayUrl = gatewayUrl,
                                        findQuery = findQuery,
                                        isActiveFindEntry = isActiveFindEntry,
                                        activeOccurrenceIndex = findHighlights.activeOccurrenceIndex,
                                        onClickBotChip = onClickBotChip,
                                        modifier = widthMod.padding(top = topGap)
                                    )
                                }
                            }
                        }
                    }
                }

                is MarkdownBlock.CodeBlock -> {
                    if (block.isClosed && block.lang.equals("mermaid", ignoreCase = true) && block.code.isNotBlank()) {
                        MermaidDiagramCard(code = block.code)
                    } else {
                        CodeBlockCard(
                            lang = block.lang,
                            code = block.code,
                            findQuery = findQuery,
                            isActiveFindEntry = isActiveFindEntry,
                            activeOccurrenceIndex = findHighlights.activeOccurrenceIndex
                        )
                    }
                }

                is MarkdownBlock.Table -> {
                    StandaloneTableCard(
                        table = block,
                        textColor = textColor,
                        allAgents = allAgents,
                        gatewayUrl = gatewayUrl,
                        onClickBotChip = onClickBotChip,
                        findQuery = findQuery,
                        isActiveFindEntry = isActiveFindEntry,
                        activeOccurrenceIndex = findHighlights.activeOccurrenceIndex
                    )
                }

                is MarkdownBlock.Blockquote -> {
                    BlockquoteCard(
                        lines = block.lines,
                        textColor = textColor,
                        allAgents = allAgents,
                        gatewayUrl = gatewayUrl,
                        findQuery = findQuery,
                        isActiveFindEntry = isActiveFindEntry,
                        activeOccurrenceIndex = findHighlights.activeOccurrenceIndex,
                        onClickBotChip = onClickBotChip
                    )
                }

                is MarkdownBlock.TaskList -> {
                    TaskListCard(
                        items = block.items,
                        textColor = textColor,
                        allAgents = allAgents,
                        gatewayUrl = gatewayUrl,
                        findQuery = findQuery,
                        isActiveFindEntry = isActiveFindEntry,
                        activeOccurrenceIndex = findHighlights.activeOccurrenceIndex,
                        onClickBotChip = onClickBotChip
                    )
                }

                is MarkdownBlock.MathBlock -> {
                    DisplayMathCard(expression = block.expression, textColor = textColor)
                }

                is MarkdownBlock.ThinkingBlock -> {
                    // Internal thinking blocks are suppressed from user-facing chat bubbles.
                }

                is MarkdownBlock.ThematicBreak -> {
                    HorizontalDivider(
                        thickness = RokBotSize.divider,
                        color = sand.strokeSoft,
                        modifier = Modifier.padding(vertical = 2.dp)
                    )
                }
            }
        }
    }
}

@Immutable
internal data class MentionTarget(
    val id: String,
    val display: String,
    val agent: AgentSummary?,
    val isEveryone: Boolean
)

@Immutable
internal data class LinkFaviconTarget(
    val id: String,
    val url: String,
    val cleanUrl: String = url.trim(),
    val origin: String = "",
    val host: String = "",
    val linkedAgentId: String? = null,
    val isInApp: Boolean = false,
    val matchedPluginIconName: String? = null,
    val isFileLink: Boolean = false,
    val fileName: String = ""
)

@Immutable
internal data class SkillChipIconTarget(
    val id: String,
    val url: String,
    val target: SkillLinkTarget
)

private const val ROK_BOT_CHIP_SCHEME = "rokbot-bot-chip://"

private val INLINE_FILE_LINK_EXTS = setOf(
    "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "csv", "tsv",
    "json", "jsonl", "md", "markdown", "txt", "log", "zip", "tar", "gz",
    "html", "htm", "xml", "yaml", "yml", "py", "kt", "ts", "js",
    "mp3", "wav", "m4a", "mp4", "mov", "png", "jpg", "jpeg", "webp"
)

private fun encodeBotChipUrl(botId: String): String =
    "$ROK_BOT_CHIP_SCHEME${java.net.URLEncoder.encode(botId, "UTF-8").replace("+", "%20")}"

internal fun buildLinkFaviconTarget(
    id: String,
    rawUrl: String,
    activePluginDeepLinks: List<ActivePluginDeepLinkRule> = emptyList()
): LinkFaviconTarget {
    val cleanUrl = rawUrl.trim()
    val linkedAgentId = extractAgentIdFromDeepLink(cleanUrl)
    val isInApp = linkedAgentId == null && isInAppDeepLinkUrl(cleanUrl)
    val matchedPluginIconName = if (isInApp && activePluginDeepLinks.isNotEmpty()) {
        resolveActivePluginDeepLink(cleanUrl, activePluginDeepLinks)?.rule?.icon
    } else null
    val pathNoQuery = cleanUrl.substringBefore('?').substringBefore('#')
    val lastSeg = pathNoQuery.substringAfterLast('/', "")
    val ext = lastSeg.substringAfterLast('.', "").lowercase(java.util.Locale.US)
    val isFileLink = linkedAgentId == null && !isInApp && ext.isNotEmpty() && ext in INLINE_FILE_LINK_EXTS
    var host = ""
    var origin = ""
    if (linkedAgentId == null && !isInApp && !isFileLink) {
        val parsed = runCatching { java.net.URI.create(cleanUrl) }.getOrNull()
        val sch = parsed?.scheme?.lowercase(java.util.Locale.US).orEmpty()
        val auth = parsed?.rawAuthority.orEmpty()
        val rawHost = parsed?.host.orEmpty()
        if ((sch == "http" || sch == "https") && auth.isNotBlank()) {
            origin = "$sch://$auth"
            host = rawHost.removePrefix("www.")
        } else if (rawHost.isNotBlank()) {
            host = rawHost.removePrefix("www.")
        }
    }
    return LinkFaviconTarget(
        id = id,
        url = rawUrl,
        cleanUrl = cleanUrl,
        origin = origin,
        host = host,
        linkedAgentId = linkedAgentId,
        isInApp = isInApp,
        matchedPluginIconName = matchedPluginIconName,
        isFileLink = isFileLink,
        fileName = if (isFileLink) lastSeg else ""
    )
}

internal data class CachedRichInline(
    val source: String,
    val annotated: AnnotatedString,
    val mentions: Map<String, MentionTarget>,
    val favicons: Map<String, LinkFaviconTarget>,
    val skillIcons: Map<String, SkillChipIconTarget>,
    val hasTapLinks: Boolean = false,
    val hasLinkMeta: Boolean = false
)

private const val MAX_RICH_INLINE_CACHE_LEN = 8000
private val NOOP_TEXT_LAYOUT_CALLBACK: (TextLayoutResult) -> Unit = {}
internal val richInlineAnnotatedCache = object : LruCache<String, CachedRichInline>(1024) {}

internal fun computeMentionLookupDigest(lookup: AgentMentionLookup): Int {
    if (lookup.mentionDigest != 0) return lookup.mentionDigest
    if (lookup.sortedByNameLen.isEmpty()) return 0
    var h = lookup.sortedByNameLen.size
    for (entry in lookup.sortedByNameLen) {
        h = 31 * h + entry.id.hashCode()
        h = 31 * h + entry.name.hashCode()
        h = 31 * h + entry.avatarColor.hashCode()
    }
    return h
}

internal fun needsInlineMentionOrLinkLookup(raw: String): Boolean =
    raw.indexOf('@') >= 0 || raw.contains("://") || raw.contains("sand-")

internal fun needsInlinePluginRules(raw: String): Boolean =
    raw.contains("/plugins/") || raw.contains("/plugin-ui/") || raw.contains("/local/plugins/") || raw.contains("rokbot://")

internal fun computePluginRulesDigest(rules: List<ActivePluginDeepLinkRule>): Int {
    if (rules.isEmpty()) return 0
    var h = rules.size
    for (r in rules) {
        h = 31 * h + r.pluginId.hashCode()
        h = 31 * h + r.pathPrefix.hashCode()
        h = 31 * h + r.openMode.hashCode()
        h = 31 * h + (r.workbenchTabId?.hashCode() ?: 0)
        h = 31 * h + (r.icon?.hashCode() ?: 0)
    }
    return h
}

internal fun buildRichInlineCacheKey(
    raw: String,
    isDark: Boolean,
    isUserBubble: Boolean,
    textColorBits: ULong,
    inlineCodeSizeBits: Float,
    includeFavicons: Boolean,
    isZh: Boolean,
    mentionLookupDigest: Int,
    pluginRulesDigest: Int
): String = buildString(64) {
    append(if (isDark) '1' else '0')
    append(if (isUserBubble) '1' else '0')
    append(if (includeFavicons) '1' else '0')
    append(if (isZh) '1' else '0')
    append('|').append(textColorBits)
    append('|').append(inlineCodeSizeBits)
    append('|').append(mentionLookupDigest)
    append('|').append(pluginRulesDigest)
    append('|').append(raw.length)
    append(':').append(raw.hashCode())
}

internal fun getOrBuildCachedRichInline(
    raw: String,
    textColor: Color,
    linkColor: Color,
    inlineCodeSize: androidx.compose.ui.unit.TextUnit,
    mentionLookup: AgentMentionLookup,
    isDark: Boolean,
    isUserBubble: Boolean,
    includeFavicons: Boolean,
    activePluginDeepLinks: List<ActivePluginDeepLinkRule>,
    isZh: Boolean,
    needsMentionLookup: Boolean,
    needsPluginRules: Boolean
): CachedRichInline {
    val canCache = raw.length <= MAX_RICH_INLINE_CACHE_LEN
    val cacheKey = if (canCache) {
        buildRichInlineCacheKey(
            raw = raw,
            isDark = isDark,
            isUserBubble = isUserBubble,
            textColorBits = textColor.value,
            inlineCodeSizeBits = inlineCodeSize.value,
            includeFavicons = includeFavicons,
            isZh = isZh,
            mentionLookupDigest = if (needsMentionLookup) computeMentionLookupDigest(mentionLookup) else 0,
            pluginRulesDigest = if (needsPluginRules) computePluginRulesDigest(activePluginDeepLinks) else 0
        )
    } else null
    if (cacheKey != null) {
        val hit = synchronized(richInlineAnnotatedCache) { richInlineAnnotatedCache.get(cacheKey) }
        if (hit != null && hit.source == raw) {
            return hit
        }
    }
    val localMentions = LinkedHashMap<String, MentionTarget>()
    val localFavicons = LinkedHashMap<String, LinkFaviconTarget>()
    val localSkillIcons = LinkedHashMap<String, SkillChipIconTarget>()
    val base = buildInlineAnnotatedString(
        raw = raw,
        textColor = textColor,
        linkColor = linkColor,
        inlineCodeSize = inlineCodeSize,
        mentionLookup = mentionLookup,
        isDark = isDark,
        isUserBubble = isUserBubble,
        includeFavicons = includeFavicons,
        activePluginDeepLinks = activePluginDeepLinks,
        isZh = isZh,
        outTargets = localMentions,
        outFavicons = localFavicons,
        outSkillIcons = localSkillIcons,
        onOpenUrl = {},
        onClickBotChip = null,
        useUriHandler = false,
        useLightweightLinkTags = true
    )
    val built = CachedRichInline(
        source = raw,
        annotated = base,
        mentions = if (localMentions.isEmpty()) emptyMap() else localMentions,
        favicons = if (localFavicons.isEmpty()) emptyMap() else localFavicons,
        skillIcons = if (localSkillIcons.isEmpty()) emptyMap() else localSkillIcons,
        hasTapLinks = base.getStringAnnotations(ROK_LINK_TAP_TAG, 0, base.length).isNotEmpty(),
        hasLinkMeta = base.getStringAnnotations(ROK_LINK_META_TAG, 0, base.length).isNotEmpty()
    )
    if (cacheKey != null) {
        synchronized(richInlineAnnotatedCache) { richInlineAnnotatedCache.put(cacheKey, built) }
    }
    return built
}

internal fun prewarmRichInlineParagraphs(
    rawMarkdown: String,
    isDark: Boolean = false,
    isZh: Boolean = true,
    isUserBubble: Boolean = false,
    mentionLookup: AgentMentionLookup = AgentMentionLookup.EMPTY,
    activePluginDeepLinks: List<ActivePluginDeepLinkRule> = emptyList(),
    userTextColorOverride: Color? = null
) {
    if (rawMarkdown.isBlank() || rawMarkdown.length > MAX_RICH_INLINE_CACHE_LEN) return

    fun warmSpan(
        raw: String,
        textColor: Color,
        inlineCodeSize: androidx.compose.ui.unit.TextUnit,
        userBubble: Boolean
    ) {
        if (raw.isBlank() || raw.length > MAX_RICH_INLINE_CACHE_LEN) return
        val needsLookup = needsInlineMentionOrLinkLookup(raw)
        val needsPlugin = needsInlinePluginRules(raw)
        getOrBuildCachedRichInline(
            raw = raw,
            textColor = textColor,
            linkColor = textColor,
            inlineCodeSize = inlineCodeSize,
            mentionLookup = if (needsLookup) mentionLookup else AgentMentionLookup.EMPTY,
            isDark = isDark,
            isUserBubble = userBubble,
            includeFavicons = true,
            activePluginDeepLinks = if (needsPlugin) activePluginDeepLinks else emptyList(),
            isZh = isZh,
            needsMentionLookup = needsLookup,
            needsPluginRules = needsPlugin
        )
    }

    if (isUserBubble) {
        val userTextColor = userTextColorOverride
            ?: if (isDark) SandDarkColors.userBubbleText else SandLightColors.userBubbleText
        val rendered = if (shouldCollapseUserMessage(rawMarkdown)) {
            collapseUserMessagePreview(rawMarkdown)
        } else {
            rawMarkdown
        }
        val bodyCodeSize = (SandChatType.body(userTextColor).fontSize.value * 0.93f).sp
        warmSpan(rendered, userTextColor, bodyCodeSize, userBubble = true)
        return
    }

    val textColor = if (isDark) SandDarkColors.textPrimary else SandLightColors.textPrimary
    val bodyCodeSize = (SandChatType.body(textColor).fontSize.value * 0.93f).sp
    val tableCodeSize = (14f * 0.93f).sp
    val quoteTextColor = textColor.copy(alpha = 0.86f)
    val quoteCodeSize = bodyCodeSize

    fun warmBlocks(blocks: List<MarkdownBlock>, ink: Color, defaultCodeSize: androidx.compose.ui.unit.TextUnit) {
        for (block in blocks) {
            when (block) {
                is MarkdownBlock.Prose -> {
                    val elements = RokBotMarkdownParser.parseProseElements(block.markdown)
                    for (el in elements) {
                        when (el) {
                            is ProseElement.Paragraph -> warmSpan(el.text, ink, defaultCodeSize, userBubble = false)
                            is ProseElement.BulletItem -> warmSpan(el.text, ink, defaultCodeSize, userBubble = false)
                            is ProseElement.OrderedItem -> warmSpan(el.text, ink, defaultCodeSize, userBubble = false)
                            is ProseElement.Heading -> {
                                val hSize = when {
                                    el.level <= 3 -> SandChatType.h1ToH3(ink).fontSize.value
                                    el.level == 4 -> SandChatType.h4(ink).fontSize.value
                                    else -> SandChatType.h5ToH6(ink).fontSize.value
                                }
                                warmSpan(el.text, ink, (hSize * 0.93f).sp, userBubble = false)
                            }
                        }
                    }
                }
                is MarkdownBlock.CodeBlock -> {
                    if (block.code.isNotBlank()) {
                        CodeHighlighter.highlight(block.code, block.lang, isDark = isDark)
                    }
                }
                is MarkdownBlock.Table -> {
                    for (cell in block.headers) warmSpan(cell, ink, tableCodeSize, userBubble = false)
                    for (row in block.rows) {
                        for (cell in row) warmSpan(cell, ink, tableCodeSize, userBubble = false)
                    }
                }
                is MarkdownBlock.Blockquote -> {
                    val joined = block.lines.joinToString("\n")
                    warmBlocks(RokBotMarkdownParser.parseBlocks(joined), quoteTextColor, quoteCodeSize)
                }
                else -> Unit
            }
        }
    }

    warmBlocks(RokBotMarkdownParser.parseBlocks(rawMarkdown), textColor, bodyCodeSize)
}

internal fun Char.isAsciiAlnum(): Boolean =
    (this in 'a'..'z') || (this in 'A'..'Z') || (this in '0'..'9')

internal val ALLOWED_EXTERNAL_LINK_SCHEMES = setOf("http", "https", "mailto")

internal fun parseAllowedExternalUri(rawUrl: String?): Uri? {
    val trimmed = rawUrl?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    val parsed = runCatching { Uri.parse(trimmed) }.getOrNull() ?: return null
    val scheme = parsed.scheme?.lowercase(java.util.Locale.US) ?: return null
    if (scheme !in ALLOWED_EXTERNAL_LINK_SCHEMES) return null
    if ((scheme == "http" || scheme == "https") && parsed.host.isNullOrBlank()) return null
    if (scheme == "mailto" && parsed.schemeSpecificPart.isNullOrBlank()) return null
    return parsed
}

internal fun launchExternalLink(
    context: Context,
    url: String,
    inAppHandler: ((String) -> Boolean)? = null
): Boolean {
    if (inAppHandler?.invoke(url) == true) return true
    val parsedUri = parseAllowedExternalUri(url)
    val opened = parsedUri != null && runCatching {
        context.startActivity(
            Intent(Intent.ACTION_VIEW, parsedUri).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
    }.isSuccess
    if (!opened) {
        Toast.makeText(
            context,
            if (java.util.Locale.getDefault().language.startsWith("zh")) "无法打开链接" else "Unable to open link",
            Toast.LENGTH_SHORT
        ).show()
    }
    return opened
}

/**
 * Renders inline Markdown + lightweight 15.dp avatar + \u2060 + medium-weight Bot mentions
 * (stripping leading `@` on resolved mentions, no heavy bordered pill box) + inline skill chips
 * (`sand-workflow:` / `sand-skill:`) + 18.dp link favicons + clickable Markdown links with
 * long-press action sheets + plain 0.93x inline code + inline math + find-in-chat highlights.
 */
@Composable
fun SandRichInlineText(
    raw: String,
    style: TextStyle,
    textColor: Color,
    allAgents: List<AgentSummary> = emptyList(),
    gatewayUrl: String? = null,
    findQuery: String = "",
    isActiveFindEntry: Boolean = false,
    activeOccurrenceIndex: Int = 0,
    onClickBotChip: ((AgentSummary) -> Unit)? = null,
    isUserBubble: Boolean = false,
    includeFavicons: Boolean = true,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val context = LocalContext.current
    val view = LocalView.current
    val inAppLinkHandler = LocalInAppLinkHandler.current
    val activePluginDeepLinks = LocalActivePluginDeepLinks.current
    val linkLongPressHandler = LocalLinkLongPressHandler.current
    val suppressBubbleLongPress = LocalSuppressBubbleLongPress.current
    val currentInAppLinkHandler by rememberUpdatedState(inAppLinkHandler)
    val currentLinkLongPressHandler by rememberUpdatedState(linkLongPressHandler)
    val currentOnClickBotChip by rememberUpdatedState(onClickBotChip)
    val density = LocalDensity.current

    val textLayoutHolder = remember { arrayOfNulls<TextLayoutResult>(1) }
    var longPressedLink by remember { mutableStateOf<MarkdownLinkTarget?>(null) }

    val linkColor = textColor
    val inlineCodeSize = (style.fontSize.value * 0.93f).sp
    val hoistedMentionLookup = LocalAgentMentionLookup.current
    val needsMentionOrLinkLookup = remember(raw) { needsInlineMentionOrLinkLookup(raw) }
    val needsPluginRules = remember(raw) { needsInlinePluginRules(raw) }
    val mentionLookup = if (needsMentionOrLinkLookup) {
        hoistedMentionLookup ?: remember(allAgents) { AgentMentionLookup.fromAgents(allAgents) }
    } else {
        AgentMentionLookup.EMPTY
    }

    val openExternalOrInApp: (String) -> Unit = { url ->
        launchExternalLink(context, url, currentInAppLinkHandler)
    }

    val isZh = LocalIsChinese.current
    val mentionLookupDigest = remember(mentionLookup, needsMentionOrLinkLookup) {
        if (needsMentionOrLinkLookup) computeMentionLookupDigest(mentionLookup) else 0
    }
    val pluginRulesDigest = remember(activePluginDeepLinks, needsPluginRules) {
        if (needsPluginRules) computePluginRulesDigest(activePluginDeepLinks) else 0
    }
    val built = remember(
        raw, textColor, linkColor, inlineCodeSize, mentionLookupDigest, pluginRulesDigest,
        colors.isDark, findQuery, isActiveFindEntry, activeOccurrenceIndex,
        isUserBubble, includeFavicons, isZh
    ) {
        if (findQuery.isEmpty() && raw.length <= MAX_RICH_INLINE_CACHE_LEN) {
            getOrBuildCachedRichInline(
                raw = raw,
                textColor = textColor,
                linkColor = linkColor,
                inlineCodeSize = inlineCodeSize,
                mentionLookup = mentionLookup,
                isDark = colors.isDark,
                isUserBubble = isUserBubble,
                includeFavicons = includeFavicons,
                activePluginDeepLinks = activePluginDeepLinks,
                isZh = isZh,
                needsMentionLookup = needsMentionOrLinkLookup,
                needsPluginRules = needsPluginRules
            )
        } else {
            val localMentions = LinkedHashMap<String, MentionTarget>()
            val localFavicons = LinkedHashMap<String, LinkFaviconTarget>()
            val localSkillIcons = LinkedHashMap<String, SkillChipIconTarget>()
            val base = buildInlineAnnotatedString(
                raw = raw,
                textColor = textColor,
                linkColor = linkColor,
                inlineCodeSize = inlineCodeSize,
                mentionLookup = mentionLookup,
                isDark = colors.isDark,
                isUserBubble = isUserBubble,
                includeFavicons = includeFavicons,
                activePluginDeepLinks = activePluginDeepLinks,
                isZh = isZh,
                outTargets = localMentions,
                outFavicons = localFavicons,
                outSkillIcons = localSkillIcons,
                onOpenUrl = {},
                onClickBotChip = null,
                useUriHandler = false,
                useLightweightLinkTags = true
            )
            val highlighted = if (findQuery.isNotEmpty()) {
                applyFindHighlights(base, findQuery, isActiveFindEntry, activeOccurrenceIndex)
            } else base
            CachedRichInline(
                source = raw,
                annotated = highlighted,
                mentions = if (localMentions.isEmpty()) emptyMap() else localMentions,
                favicons = if (localFavicons.isEmpty()) emptyMap() else localFavicons,
                skillIcons = if (localSkillIcons.isEmpty()) emptyMap() else localSkillIcons,
                hasTapLinks = highlighted.getStringAnnotations(ROK_LINK_TAP_TAG, 0, highlighted.length).isNotEmpty(),
                hasLinkMeta = highlighted.getStringAnnotations(ROK_LINK_META_TAG, 0, highlighted.length).isNotEmpty()
            )
        }
    }

    val annotated = built.annotated
    val mentionTargets = built.mentions
    val faviconTargets = built.favicons
    val skillIconTargets = built.skillIcons
    val currentMentionLookup by rememberUpdatedState(mentionLookup)
    val dispatchTapUrl: (String) -> Unit = { url ->
        if (url.startsWith(ROK_BOT_CHIP_SCHEME)) {
            val botId = decodeLinkSegment(url.removePrefix(ROK_BOT_CHIP_SCHEME))
            val bot = currentMentionLookup.findById(botId)?.toSummary()
                ?: AgentSummary(id = botId, name = botId)
            val cb = currentOnClickBotChip
            if (cb != null) {
                cb(bot)
            } else {
                currentInAppLinkHandler?.invoke("rokbot-local://agent/${Uri.encode(bot.id)}")
            }
        } else {
            openExternalOrInApp(url)
        }
    }

    val inlineContent = remember(mentionTargets, faviconTargets, skillIconTargets, mentionLookupDigest, gatewayUrl, colors.isDark, isUserBubble, textColor, density.density, density.fontScale) {
        if (mentionTargets.isEmpty() && faviconTargets.isEmpty() && skillIconTargets.isEmpty()) {
            return@remember emptyMap<String, InlineTextContent>()
        }
        val map = LinkedHashMap<String, InlineTextContent>()
        val avatarSideSp = with(density) { 15.dp.toSp() }
        mentionTargets.forEach { (key, target) ->
            map[key] = InlineTextContent(
                Placeholder(
                    width = avatarSideSp,
                    height = avatarSideSp,
                    placeholderVerticalAlign = PlaceholderVerticalAlign.Center
                )
            ) {
                InlineBotAvatarView(
                    target = target,
                    allAgents = emptyList(),
                    gatewayUrl = gatewayUrl,
                    isUserBubble = isUserBubble,
                    bubbleTextColor = textColor,
                    onClick = {
                        target.agent?.let { bot ->
                            val cb = currentOnClickBotChip
                            if (cb != null) {
                                cb(bot)
                            } else {
                                currentInAppLinkHandler?.invoke("rokbot-local://agent/${Uri.encode(bot.id)}")
                            }
                        }
                    }
                )
            }
        }
        val favWidthSp = with(density) { 23.dp.toSp() }
        val favHeightSp = with(density) { 18.dp.toSp() }
        faviconTargets.forEach { (key, fav) ->
            val preResolvedBot = fav.linkedAgentId?.let { id ->
                mentionLookup.findById(id)?.toSummary() ?: AgentSummary(id = id, name = id)
            }
            map[key] = InlineTextContent(
                Placeholder(
                    width = favWidthSp,
                    height = favHeightSp,
                    placeholderVerticalAlign = PlaceholderVerticalAlign.Center
                )
            ) {
                InlineLinkFaviconView(
                    target = fav,
                    isUserBubble = isUserBubble,
                    bubbleTextColor = textColor,
                    linkedBot = preResolvedBot,
                    gatewayUrl = gatewayUrl,
                    onClickBotChip = { bot ->
                        val cb = currentOnClickBotChip
                        if (cb != null) {
                            cb(bot)
                        } else {
                            currentInAppLinkHandler?.invoke("rokbot-local://agent/${Uri.encode(bot.id)}")
                        }
                    },
                    onOpenUrl = { openExternalOrInApp(fav.cleanUrl) }
                )
            }
        }
        val skillWidthSp = with(density) { 18.dp.toSp() }
        val skillHeightSp = with(density) { 16.dp.toSp() }
        skillIconTargets.forEach { (key, skillTarget) ->
            map[key] = InlineTextContent(
                Placeholder(
                    width = skillWidthSp,
                    height = skillHeightSp,
                    placeholderVerticalAlign = PlaceholderVerticalAlign.Center
                )
            ) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(end = 2.dp)
                        .clip(RoundedCornerShape(4.dp))
                        .background(
                            if (isUserBubble) textColor.copy(alpha = 0.16f)
                            else colors.bgSurface2
                        ),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        imageVector = Icons.Rounded.AutoAwesome,
                        contentDescription = null,
                        tint = if (isUserBubble) textColor else colors.textPrimary.copy(alpha = 0.8f),
                        modifier = Modifier.size(11.dp)
                    )
                }
            }
        }
        map
    }

    val linkGestureModifier = remember(annotated, built.hasTapLinks, built.hasLinkMeta, suppressBubbleLongPress) {
        if (!built.hasTapLinks && !built.hasLinkMeta) {
            Modifier
        } else {
            Modifier.pointerInput(annotated) {
                awaitEachGesture {
                    val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                    val layout = textLayoutHolder[0] ?: return@awaitEachGesture
                    val pos = down.position
                    if (pos.y < 0f || pos.y > layout.size.height.toFloat()) return@awaitEachGesture
                    val line = layout.getLineForVerticalPosition(pos.y)
                    val lineLeft = layout.getLineLeft(line)
                    val lineRight = layout.getLineRight(line)
                    if (pos.x < lineLeft - 8f || pos.x > lineRight + 8f) return@awaitEachGesture
                    val maxIdx = (annotated.length - 1).coerceAtLeast(0)
                    val charOffset = layout.getOffsetForPosition(pos).coerceIn(0, maxIdx)
                    val lineStart = layout.getLineStart(line)
                    val lineEnd = layout.getLineEnd(line, visibleEnd = false)
                    val prevSameLine = charOffset > lineStart && charOffset - 1 < lineEnd

                    val tapUrl = annotated.getStringAnnotations(ROK_LINK_TAP_TAG, charOffset, charOffset).firstOrNull()?.item
                        ?: if (prevSameLine) {
                            annotated.getStringAnnotations(ROK_LINK_TAP_TAG, charOffset - 1, charOffset - 1).firstOrNull()?.item
                        } else null
                    val metaHit = annotated.getStringAnnotations(ROK_LINK_META_TAG, charOffset, charOffset).firstOrNull()
                        ?: if (prevSameLine) {
                            annotated.getStringAnnotations(ROK_LINK_META_TAG, charOffset - 1, charOffset - 1).firstOrNull()
                        } else null
                    val metaTarget = metaHit?.item?.let(::decodeLinkMeta)
                    if (tapUrl == null && metaTarget == null) return@awaitEachGesture

                    val touchSlop = viewConfiguration.touchSlop
                    val timeoutMs = viewConfiguration.longPressTimeoutMillis
                    var lifted = false
                    var movedTooFar = false
                    var lastUpConsumed = false
                    var upChange: androidx.compose.ui.input.pointer.PointerInputChange? = null
                    val timedOut = withTimeoutOrNull(timeoutMs) {
                        while (true) {
                            val event = awaitPointerEvent(PointerEventPass.Initial)
                            val ch = event.changes.firstOrNull { it.id == down.id }
                            if (ch == null || !ch.pressed) {
                                lifted = true
                                lastUpConsumed = ch?.isConsumed == true
                                upChange = ch
                                break
                            }
                            val dist = hypot(ch.position.x - pos.x, ch.position.y - pos.y)
                            if (dist > touchSlop) {
                                movedTooFar = true
                                break
                            }
                        }
                    } == null
                    if (lifted && !movedTooFar && tapUrl != null && !lastUpConsumed) {
                        upChange?.consume()
                        dispatchTapUrl(tapUrl)
                    } else if (timedOut && !lifted && !movedTooFar && metaTarget != null) {
                        suppressBubbleLongPress?.value = true
                        try {
                            RokBotHaptics.longPressTrigger(view)
                            val cb = currentLinkLongPressHandler
                            if (cb != null) {
                                cb(metaTarget)
                            } else {
                                longPressedLink = metaTarget
                            }
                            while (true) {
                                val event = awaitPointerEvent(PointerEventPass.Initial)
                                event.changes.forEach { it.consume() }
                                val ch = event.changes.firstOrNull { it.id == down.id }
                                if (ch == null || !ch.pressed) break
                            }
                        } finally {
                            suppressBubbleLongPress?.value = false
                        }
                    }
                }
            }
        }
    }

    if (inlineContent.isEmpty() &&
        annotated.spanStyles.isEmpty() &&
        annotated.paragraphStyles.isEmpty() &&
        !built.hasTapLinks &&
        !built.hasLinkMeta
    ) {
        Text(
            text = annotated.text,
            style = style,
            modifier = modifier
        )
    } else {
        Text(
            text = annotated,
            style = style,
            inlineContent = inlineContent,
            onTextLayout = if (built.hasTapLinks || built.hasLinkMeta) {
                { res -> textLayoutHolder[0] = res }
            } else {
                NOOP_TEXT_LAYOUT_CALLBACK
            },
            modifier = modifier.then(linkGestureModifier)
        )
    }

    val activeSheetLink = longPressedLink
    if (activeSheetLink != null) {
        MarkdownLinkActionSheet(
            target = activeSheetLink,
            onDismiss = { longPressedLink = null },
            onOpen = {
                longPressedLink = null
                openExternalOrInApp(activeSheetLink.url)
            }
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun MarkdownLinkActionSheet(
    target: MarkdownLinkTarget,
    onDismiss: () -> Unit,
    onOpen: () -> Unit
) {
    val colors = RokBotPalette
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val copyText: (String, String) -> Unit = { value, msg ->
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
        cm?.setPrimaryClip(ClipData.newPlainText("RokBot", value))
        Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
        onDismiss()
    }
    val shareLink: () -> Unit = {
        runCatching {
            val sendIntent = Intent(Intent.ACTION_SEND).apply {
                type = "text/plain"
                putExtra(Intent.EXTRA_TEXT, target.url)
            }
            context.startActivity(
                Intent.createChooser(sendIntent, if (isZh) "分享链接" else "Share link")
                    .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            )
        }
        onDismiss()
    }
    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgCard,
        scrimColor = Color.Black.copy(alpha = 0.42f),
        shape = RoundedCornerShape(topStart = 20.dp, topEnd = 20.dp)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 16.dp)
                .padding(bottom = 16.dp)
        ) {
            Text(
                text = target.label,
                color = colors.textPrimary,
                fontSize = 15.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(horizontal = 4.dp)
            )
            Text(
                text = target.url,
                color = colors.textMuted,
                fontSize = 12.sp,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(start = 4.dp, end = 4.dp, top = 2.dp, bottom = 10.dp)
            )
            HorizontalDivider(thickness = RokBotSize.divider, color = colors.borderSubtle)
            Spacer(Modifier.height(4.dp))
            when (target.kind) {
                MarkdownLinkKind.WEB -> {
                    LinkSheetActionRow(Icons.Rounded.OpenInBrowser, tr("在浏览器中打开", "Open in browser"), onOpen)
                    LinkSheetActionRow(Icons.Rounded.Link, tr("复制链接", "Copy link")) {
                        copyText(target.url, if (isZh) "已复制链接" else "Link copied")
                    }
                    LinkSheetActionRow(Icons.Rounded.ContentCopy, tr("复制文字", "Copy text")) {
                        copyText(target.label, if (isZh) "已复制文字" else "Text copied")
                    }
                    LinkSheetActionRow(Icons.Rounded.Share, tr("分享链接", "Share link"), shareLink)
                }
                MarkdownLinkKind.SKILL -> {
                    LinkSheetActionRow(Icons.Rounded.AutoAwesome, tr("查看技能", "View skill"), onOpen)
                    LinkSheetActionRow(Icons.Rounded.ContentCopy, tr("复制技能名称", "Copy skill name")) {
                        copyText(target.label, if (isZh) "已复制技能名称" else "Skill name copied")
                    }
                    LinkSheetActionRow(Icons.Rounded.Link, tr("复制技能引用", "Copy skill reference")) {
                        copyText("[${target.label}](${target.url})", if (isZh) "已复制技能引用" else "Skill reference copied")
                    }
                }
                MarkdownLinkKind.BOT -> {
                    LinkSheetActionRow(Icons.Rounded.ChatBubbleOutline, tr("打开对话", "Open chat"), onOpen)
                    LinkSheetActionRow(Icons.Rounded.ContentCopy, tr("复制名称", "Copy name")) {
                        copyText(target.label, if (isZh) "已复制名称" else "Name copied")
                    }
                }
                MarkdownLinkKind.MESSAGE_JUMP -> {
                    LinkSheetActionRow(Icons.Rounded.Forum, tr("跳转到消息", "Jump to message"), onOpen)
                    LinkSheetActionRow(Icons.Rounded.Link, tr("复制引用", "Copy link")) {
                        copyText(target.url, if (isZh) "已复制引用" else "Reference copied")
                    }
                }
                MarkdownLinkKind.MAILTO_TEL, MarkdownLinkKind.IN_APP -> {
                    LinkSheetActionRow(Icons.Rounded.OpenInBrowser, tr("打开", "Open"), onOpen)
                    LinkSheetActionRow(Icons.Rounded.Link, tr("复制", "Copy")) {
                        copyText(target.url, if (isZh) "已复制" else "Copied")
                    }
                    LinkSheetActionRow(Icons.Rounded.Share, tr("分享", "Share"), shareLink)
                }
            }
        }
    }
}

@Composable
private fun LinkSheetActionRow(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 8.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically
    ) {
        Icon(icon, contentDescription = null, tint = colors.textPrimary, modifier = Modifier.size(20.dp))
        Spacer(Modifier.width(12.dp))
        Text(text = label, color = colors.textPrimary, fontSize = 15.sp, fontWeight = FontWeight.Medium)
    }
}

@Composable
private fun InlineMiniBotAvatar(
    agent: AgentSummary,
    gatewayUrl: String?,
    size: Dp = 15.dp
) {
    val avatarUrl = remember(agent.id, agent.avatarUrl, agent.avatarDataUrl, agent.avatarVersion, gatewayUrl) {
        resolveAvatarUrl(agent, gatewayUrl)
    }
    val baseColor = remember(agent.id, agent.avatarColor) {
        AvatarHelpers.parseColor(agent.avatarColor) ?: AvatarHelpers.colorFor(agent.id)
    }
    val eyeColor = remember(baseColor) {
        if (baseColor.luminance() > 0.62f) Color(0xFF141414) else Color(0xFFFCFCFC)
    }
    if (!avatarUrl.isNullOrBlank()) {
        val ctx = LocalContext.current
        val scrollSignal = LocalChatScrollSignal.current
        val memKey = remember(agent.id, avatarUrl) { "mini_bot_av:${agent.id}:${avatarUrl.length}:${fastStringFingerprint(avatarUrl)}" }
        val hasCoilHit = remember(memKey, ctx) {
            coil3.SingletonImageLoader.get(ctx).memoryCache
                ?.get(coil3.memory.MemoryCache.Key(memKey)) != null
        }
        var decodeGateOpen by remember(memKey, hasCoilHit) {
            mutableStateOf(hasCoilHit || !scrollSignal.isScrolling)
        }
        LaunchedEffect(memKey, hasCoilHit) {
            if (!decodeGateOpen) {
                awaitChatScrollSettled(scrollSignal, settleMs = 100L)
                decodeGateOpen = true
            }
        }
        if (decodeGateOpen) {
            val req = remember(avatarUrl, memKey, ctx) {
                coil3.request.ImageRequest.Builder(ctx)
                    .data(avatarUrl)
                    .size(64, 64)
                    .precision(coil3.size.Precision.INEXACT)
                    .memoryCacheKey(memKey)
                    .build()
            }
            AsyncImage(
                model = req,
                contentDescription = null,
                contentScale = ContentScale.Crop,
                modifier = Modifier
                    .size(size)
                    .clip(CircleShape)
            )
        } else {
            Spacer(
                modifier = Modifier
                    .size(size)
                    .drawBehind {
                        val r = this.size.minDimension / 2f
                        drawCircle(color = baseColor, radius = r, center = Offset(r, r))
                    }
            )
        }
    } else {
        Spacer(
            modifier = Modifier
                .size(size)
                .drawBehind {
                    val s = this.size.minDimension
                    val r = s / 2f
                    val center = Offset(r, r)
                    drawCircle(color = baseColor, radius = r, center = center)
                    drawCircle(
                        color = Color.White.copy(alpha = 0.24f),
                        radius = r * 0.36f,
                        center = Offset(r * 0.72f, r * 0.62f)
                    )
                    val eyeR = (s * 0.085f).coerceAtLeast(1f)
                    drawCircle(color = eyeColor, radius = eyeR, center = Offset(r * 0.70f, r * 1.02f))
                    drawCircle(color = eyeColor, radius = eyeR, center = Offset(r * 1.30f, r * 1.02f))
                }
        )
    }
}

@Composable
private fun InlineBotAvatarView(
    target: MentionTarget,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    isUserBubble: Boolean,
    bubbleTextColor: Color,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val hue = target.agent?.let { BotHues.forAgent(it, colors.isDark) }
    val chipInk = when {
        isUserBubble -> bubbleTextColor
        hue != null -> hue.strong
        else -> sand.blueAccent
    }

    Box(
        modifier = Modifier.fillMaxSize(),
        contentAlignment = Alignment.Center
    ) {
        if (target.agent != null) {
            InlineMiniBotAvatar(
                agent = target.agent,
                gatewayUrl = gatewayUrl,
                size = 15.dp
            )
        } else {
            Box(
                modifier = Modifier
                    .size(15.dp)
                    .clip(CircleShape)
                    .background(chipInk.copy(alpha = 0.16f)),
                contentAlignment = Alignment.Center
            ) {
                Icon(
                    imageVector = Icons.Rounded.Groups,
                    contentDescription = null,
                    tint = chipInk,
                    modifier = Modifier.size(10.dp)
                )
            }
        }
    }
}

internal object InlineFaviconCache {
    private const val MAX_ENTRIES = 128
    private const val NEGATIVE_TTL_MS = 5 * 60_000L
    private const val MAX_ICON_BYTES = 128 * 1024
    private const val MAX_HTML_BYTES = 128 * 1024
    private const val MAX_REDIRECTS = 5
    private const val CHROME_MOBILE_UA =
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Mobile Safari/537.36"

    private data class CacheEntry(
        val bitmap: ImageBitmap?,
        val savedAtMs: Long
    )

    private val lock = Any()
    private val cache = object : LinkedHashMap<String, CacheEntry>(MAX_ENTRIES, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, CacheEntry>?): Boolean =
            size > MAX_ENTRIES
    }
    private val inflight = java.util.concurrent.ConcurrentHashMap<String, kotlinx.coroutines.Deferred<ImageBitmap?>>()
    private val scope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + kotlinx.coroutines.Dispatchers.IO)
    private val hostFallbackSemaphore = Semaphore(3)
    private val httpClient: okhttp3.OkHttpClient by lazy {
        val baseBuilder = runCatching { RokBotApp.instance.okHttpClient.newBuilder() }
            .getOrElse { okhttp3.OkHttpClient.Builder() }
        baseBuilder
            .followRedirects(false)
            .followSslRedirects(false)
            .connectTimeout(5, java.util.concurrent.TimeUnit.SECONDS)
            .readTimeout(5, java.util.concurrent.TimeUnit.SECONDS)
            .dns(
                object : okhttp3.Dns {
                    override fun lookup(hostname: String): List<java.net.InetAddress> {
                        return PublicUrlValidator.resolveAndValidatePublicHost(hostname)
                            ?: throw java.net.UnknownHostException("Blocked non-public favicon host: $hostname")
                    }
                }
            )
            .addNetworkInterceptor { chain ->
                val resolvedAddr = chain.connection()?.socket()?.inetAddress
                if (resolvedAddr != null && !PublicUrlValidator.isAllowedResolvedAddress(resolvedAddr)) {
                    throw java.io.IOException(
                        "Blocked favicon connection to resolved non-public IP: ${resolvedAddr.hostAddress}"
                    )
                }
                chain.proceed(chain.request())
            }
            .build()
    }

    internal val client: okhttp3.OkHttpClient
        get() = httpClient

    private fun originKey(rawUrl: String): String {
        val uri = runCatching { java.net.URI.create(rawUrl.trim()) }.getOrNull() ?: return ""
        val scheme = uri.scheme?.lowercase().orEmpty()
        if (scheme != "http" && scheme != "https") return ""
        val authority = uri.authority ?: return ""
        if (authority.isBlank()) return ""
        return "$scheme://$authority"
    }

    private fun readFresh(origin: String): Pair<Boolean, ImageBitmap?> {
        if (origin.isBlank()) return false to null
        val now = System.currentTimeMillis()
        synchronized(lock) {
            val entry = cache[origin] ?: return false to null
            if (entry.bitmap == null && now - entry.savedAtMs > NEGATIVE_TTL_MS) {
                cache.remove(origin)
                return false to null
            }
            return true to entry.bitmap
        }
    }

    private fun put(origin: String, bitmap: ImageBitmap?) {
        if (origin.isBlank()) return
        synchronized(lock) {
            cache[origin] = CacheEntry(bitmap = bitmap, savedAtMs = System.currentTimeMillis())
        }
    }

    fun peek(origin: String): ImageBitmap? = readFresh(origin).second

    fun hasFreshEntry(origin: String): Boolean = readFresh(origin).first

    fun clear() {
        synchronized(lock) {
            cache.clear()
        }
        inflight.values.forEach { it.cancel() }
        inflight.clear()
    }

    fun seedFromDataUrl(url: String, faviconDataUrl: String?) {
        if (faviconDataUrl.isNullOrBlank()) return
        val origin = originKey(url)
        if (origin.isBlank()) return
        if (readFresh(origin).second != null) return
        val decoded = FaviconDecoder.decodeDataUrlToBitmap(faviconDataUrl)?.asImageBitmap() ?: return
        put(origin, decoded)
    }

    suspend fun fetch(
        origin: String,
        pageUrl: String,
        hostFallback: (suspend (String) -> String?)? = null
    ): ImageBitmap? {
        if (origin.isBlank()) return null
        val (hit, cached) = readFresh(origin)
        if (hit) return cached

        // Fast-path: reuse any already-cached LinkPreviewCard favicon for this URL.
        val (_, lp) = LinkPreviewCache.get(pageUrl)
        lp?.faviconDataUrl?.let { favData ->
            val decoded = FaviconDecoder.decodeDataUrlToBitmap(favData)?.asImageBitmap()
            if (decoded != null) {
                put(origin, decoded)
                return decoded
            }
        }

        val deferred = inflight.computeIfAbsent(origin) {
            scope.async {
                try {
                    val bitmap =
                        downloadAndDecodeIcon("$origin/favicon.ico")
                            ?: fetchHeadCandidatesAndDecode(pageUrl)
                            ?: downloadAndDecodeIcon("$origin/apple-touch-icon.png")
                            ?: downloadAndDecodeIcon("$origin/favicon.png")
                            ?: fetchViaHostFallback(pageUrl, hostFallback)
                    put(origin, bitmap)
                    bitmap
                } catch (_: Throwable) {
                    put(origin, null)
                    null
                } finally {
                    inflight.remove(origin)
                }
            }
        }
        return deferred.await()
    }

    private suspend fun fetchViaHostFallback(
        pageUrl: String,
        hostFallback: (suspend (String) -> String?)?
    ): ImageBitmap? {
        if (hostFallback == null || !isSafePublicHttpUrl(pageUrl)) return null
        val raw = runCatching {
            hostFallbackSemaphore.withPermit {
                withTimeoutOrNull(8_000L) { hostFallback(pageUrl) }
            }
        }.getOrNull()?.trim().orEmpty()
        if (raw.isEmpty()) return null
        return when {
            raw.startsWith("data:", ignoreCase = true) ->
                FaviconDecoder.decodeDataUrlToBitmap(raw)?.asImageBitmap()
            raw.startsWith("http://", ignoreCase = true) || raw.startsWith("https://", ignoreCase = true) ->
                downloadAndDecodeIcon(raw)
            else -> null
        }
    }

    internal fun isSafePublicHttpUrl(
        rawUrl: String,
        resolveDns: Boolean = true,
        dnsLookup: (String) -> Array<java.net.InetAddress> = { java.net.InetAddress.getAllByName(it) }
    ): Boolean = PublicUrlValidator.isSafePublicHttpUrl(
        rawUrl = rawUrl,
        resolveDns = resolveDns,
        dnsLookup = dnsLookup
    )

    internal fun resolveSafeRedirectTarget(
        currentUrl: String,
        locationHeader: String,
        urlValidator: (String) -> Boolean = { isSafePublicHttpUrl(it) }
    ): String? {
        val next = runCatching {
            currentUrl.toHttpUrlOrNull()?.resolve(locationHeader)?.toString()
        }.getOrNull() ?: return null
        if (PublicUrlValidator.isHttpsDowngradeRedirect(currentUrl, next)) {
            return null
        }
        if (!urlValidator(next)) {
            return null
        }
        return next
    }

    internal fun fetchBytesWithRedirects(
        startUrl: String,
        accept: String,
        maxBytes: Int,
        client: okhttp3.OkHttpClient = httpClient,
        urlValidator: (String) -> Boolean = { isSafePublicHttpUrl(it) }
    ): Triple<String, String, ByteArray>? {
        var current = startUrl
        for (hop in 0..MAX_REDIRECTS) {
            if (!urlValidator(current)) return null
            val req = okhttp3.Request.Builder()
                .url(current)
                .header("User-Agent", CHROME_MOBILE_UA)
                .header("Accept", accept)
                .header("Accept-Language", "zh-CN,zh;q=0.9,en;q=0.8")
                .get()
                .build()
            val result = runCatching {
                client.newCall(req).execute().use { resp ->
                    if (resp.code in setOf(301, 302, 303, 307, 308)) {
                        val loc = resp.header("Location") ?: return@use null to null
                        val next = resolveSafeRedirectTarget(current, loc, urlValidator)
                        return@use next to null
                    }
                    if (!resp.isSuccessful) return@use null to null
                    val body = resp.body ?: return@use null to null
                    val ct = resp.header("Content-Type")?.lowercase().orEmpty()
                    val out = java.io.ByteArrayOutputStream()
                    val buf = ByteArray(4096)
                    body.byteStream().use { input ->
                        while (out.size() < maxBytes) {
                            val n = input.read(buf, 0, minOf(buf.size, maxBytes - out.size()))
                            if (n <= 0) break
                            out.write(buf, 0, n)
                        }
                    }
                    val bytes = out.toByteArray()
                    null to (if (bytes.isNotEmpty()) Triple(current, ct, bytes) else null)
                }
            }.getOrNull() ?: return null
            val redirectTarget = result.first
            val payload = result.second
            if (payload != null) return payload
            if (redirectTarget != null) {
                current = redirectTarget
                continue
            }
            return null
        }
        return null
    }

    private fun downloadAndDecodeIcon(rawUrl: String): ImageBitmap? {
        val hit = fetchBytesWithRedirects(
            startUrl = rawUrl,
            accept = "image/png,image/webp,image/jpeg,image/gif,image/x-icon,image/vnd.microsoft.icon,*/*;q=0.5",
            maxBytes = MAX_ICON_BYTES
        ) ?: return null
        val (_, ct, bytes) = hit
        if (ct.contains("svg") || ct.contains("text/html") || ct.contains("application/xhtml")) return null
        return FaviconDecoder.decodeFaviconToBitmap(bytes)?.asImageBitmap()
    }

    private fun fetchHeadCandidatesAndDecode(pageUrl: String): ImageBitmap? {
        val hit = fetchBytesWithRedirects(
            startUrl = pageUrl,
            accept = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.1",
            maxBytes = MAX_HTML_BYTES
        ) ?: return null
        val (finalUrl, ct, bytes) = hit
        if (ct.isNotBlank() && !ct.contains("html") && !ct.contains("xhtml")) return null
        val html = String(bytes, Charsets.UTF_8)
        val candidates = FaviconDecoder.extractHeadIconCandidates(html, finalUrl)
        for (candidate in candidates.take(4)) {
            if (candidate.equals("$finalUrl/favicon.ico", ignoreCase = true)) continue
            val decoded = downloadAndDecodeIcon(candidate)
            if (decoded != null) return decoded
        }
        return null
    }
}

@Composable
private fun InlineLinkFaviconView(
    target: LinkFaviconTarget,
    isUserBubble: Boolean,
    bubbleTextColor: Color,
    linkedBot: AgentSummary? = null,
    gatewayUrl: String? = null,
    onClickBotChip: ((AgentSummary) -> Unit)? = null,
    onOpenUrl: (() -> Unit)? = null
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens

    Box(
        modifier = Modifier
            .fillMaxSize()
            .padding(end = 5.dp),
        contentAlignment = Alignment.CenterStart
    ) {
        when {
            linkedBot != null -> {
                InlineMiniBotAvatar(
                    agent = linkedBot,
                    gatewayUrl = gatewayUrl,
                    size = 15.dp
                )
            }
            target.isInApp -> {
                Box(
                    modifier = Modifier
                        .size(17.dp)
                        .clip(RoundedCornerShape(5.dp))
                        .background(if (isUserBubble) bubbleTextColor.copy(alpha = 0.18f) else sand.blueAccent.copy(alpha = 0.14f)),
                    contentAlignment = Alignment.Center
                ) {
                    Icon(
                        imageVector = if (target.matchedPluginIconName != null) resolvePluginIcon(target.matchedPluginIconName) else Icons.Rounded.AutoAwesome,
                        contentDescription = null,
                        tint = if (isUserBubble) bubbleTextColor else sand.blueAccent,
                        modifier = Modifier.size(11.dp)
                    )
                }
            }
            target.isFileLink && target.fileName.isNotBlank() -> {
                FileKindIcon(
                    fileName = target.fileName,
                    size = 18.dp
                )
            }
            target.host.isNotBlank() -> {
                val origin = target.origin
                val hostFallback = LocalLinkFaviconFallbackFetcher.current
                val scrollSignal = LocalChatScrollSignal.current
                var faviconBitmap by remember(origin) { mutableStateOf(InlineFaviconCache.peek(origin)) }
                if (origin.isNotBlank() && faviconBitmap == null) {
                    LaunchedEffect(origin, target.cleanUrl, hostFallback) {
                        val freshPeek = InlineFaviconCache.peek(origin)
                        if (freshPeek != null) {
                            faviconBitmap = freshPeek
                            return@LaunchedEffect
                        }
                        if (!InlineFaviconCache.hasFreshEntry(origin)) {
                            awaitChatScrollSettled(scrollSignal, settleMs = 120L)
                            faviconBitmap = InlineFaviconCache.peek(origin)
                                ?: InlineFaviconCache.fetch(origin, target.cleanUrl, hostFallback)
                        }
                    }
                }
                val bmp = faviconBitmap
                if (bmp != null) {
                    Image(
                        bitmap = bmp,
                        contentDescription = null,
                        contentScale = ContentScale.Crop,
                        modifier = Modifier
                            .size(18.dp)
                            .clip(RoundedCornerShape(4.dp))
                    )
                } else {
                    Icon(
                        imageVector = Icons.Rounded.Language,
                        contentDescription = null,
                        tint = if (isUserBubble) bubbleTextColor.copy(alpha = 0.80f) else sand.textTertiary,
                        modifier = Modifier.size(16.dp)
                    )
                }
            }
            else -> {
                Icon(
                    imageVector = Icons.Rounded.Language,
                    contentDescription = null,
                    tint = if (isUserBubble) bubbleTextColor else colors.textMuted,
                    modifier = Modifier.size(14.dp)
                )
            }
        }
    }
}

/**
 * Recursive inline Markdown parser supporting nested `**bold *italic* \`code\` [link](url)**`,
 * `__bold__`, `*italic*`, `_italic_`, `~~strike~~`, `` `code` ``, `$math$`,
 * `[label](url)` + bare URLs with `18.dp` favicons, and `@bot` mentions with email-safe `![a-zA-Z0-9]` boundary.
 */
internal fun buildInlineAnnotatedString(
    raw: String,
    textColor: Color,
    linkColor: Color,
    inlineCodeSize: androidx.compose.ui.unit.TextUnit,
    allAgents: List<AgentSummary>,
    isDark: Boolean = false,
    isUserBubble: Boolean = false,
    includeFavicons: Boolean = false,
    activePluginDeepLinks: List<ActivePluginDeepLinkRule> = emptyList(),
    isZh: Boolean = false,
    outTargets: MutableMap<String, MentionTarget>,
    outFavicons: MutableMap<String, LinkFaviconTarget> = LinkedHashMap(),
    outSkillIcons: MutableMap<String, SkillChipIconTarget> = LinkedHashMap(),
    onOpenUrl: (String) -> Unit,
    onClickBotChip: ((AgentSummary) -> Unit)? = null
): AnnotatedString {
    val needsLookup = raw.indexOf('@') >= 0 || raw.contains("://") || raw.contains("sand-")
    val lookup = if (needsLookup) AgentMentionLookup.fromAgents(allAgents) else AgentMentionLookup.EMPTY
    return buildInlineAnnotatedString(
        raw = raw,
        textColor = textColor,
        linkColor = linkColor,
        inlineCodeSize = inlineCodeSize,
        mentionLookup = lookup,
        isDark = isDark,
        isUserBubble = isUserBubble,
        includeFavicons = includeFavicons,
        activePluginDeepLinks = activePluginDeepLinks,
        isZh = isZh,
        outTargets = outTargets,
        outFavicons = outFavicons,
        outSkillIcons = outSkillIcons,
        onOpenUrl = onOpenUrl,
        onClickBotChip = onClickBotChip
    )
}

internal fun buildInlineAnnotatedString(
    raw: String,
    textColor: Color,
    linkColor: Color,
    inlineCodeSize: androidx.compose.ui.unit.TextUnit,
    mentionLookup: AgentMentionLookup,
    isDark: Boolean = false,
    isUserBubble: Boolean = false,
    includeFavicons: Boolean = false,
    activePluginDeepLinks: List<ActivePluginDeepLinkRule> = emptyList(),
    isZh: Boolean = false,
    outTargets: MutableMap<String, MentionTarget>,
    outFavicons: MutableMap<String, LinkFaviconTarget> = LinkedHashMap(),
    outSkillIcons: MutableMap<String, SkillChipIconTarget> = LinkedHashMap(),
    onOpenUrl: (String) -> Unit,
    onClickBotChip: ((AgentSummary) -> Unit)? = null,
    useUriHandler: Boolean = false,
    useLightweightLinkTags: Boolean = false
): AnnotatedString = buildAnnotatedString {
    val hasAt = raw.indexOf('@') >= 0
    val sortedAgentsByNameLen = if (hasAt) mentionLookup.sortedByNameLen else emptyList()

    var mentionCounter = 0
    var faviconCounter = 0
    var skillCounter = 0

    fun findClosingDelim(src: String, start: Int, end: Int, delim: String, requireWordBoundary: Boolean = false): Int {
        var idx = start
        while (idx <= end - delim.length) {
            if (src[idx] == '\\' && idx + 1 < end) {
                idx += 2
                continue
            }
            if (src[idx] == '`') {
                val codeEnd = src.indexOf('`', idx + 1)
                if (codeEnd in (idx + 1) until end) {
                    idx = codeEnd + 1
                    continue
                }
            }
            if (src.startsWith(delim, idx) && idx > start) {
                if (delim.length == 1 && idx + 1 < end && src[idx + 1] == delim[0]) {
                    idx += 2
                    continue
                }
                val prev = src[idx - 1]
                if (!prev.isWhitespace() && !(delim.length == 2 && prev == '_')) {
                    if (!requireWordBoundary || idx + delim.length >= end || (!src[idx + delim.length].isLetterOrDigit() && src[idx + delim.length] != '_')) {
                        return idx
                    }
                }
            }
            idx++
        }
        return -1
    }

    fun parseRange(start: Int, end: Int, baseStyle: SpanStyle, allowLinksAndFavicons: Boolean = true) {
        val rangeHasAt = hasAt && raw.indexOf('@', start).let { it in start until end }
        var i = start
        var runStart = -1

        fun flushPlain(upto: Int) {
            if (runStart >= 0 && upto > runStart) {
                withStyle(baseStyle) {
                    append(raw, runStart, upto)
                }
                runStart = -1
            }
        }

        while (i < end) {
            // 0. Escaped punctuation
            if (raw[i] == '\\' && i + 1 < end && raw[i + 1] in "*_`~[]()\\$") {
                flushPlain(i)
                withStyle(baseStyle) { append(raw[i + 1]) }
                i += 2
                continue
            }

            // 1. Markdown Link [label](url)
            if (allowLinksAndFavicons && raw[i] == '[') {
                val lm = MD_LINK_REGEX.matchAt(raw, i)
                val candidateUrl = lm?.groupValues?.getOrNull(2)
                val isValidMatchedUrl = candidateUrl != null &&
                    (!candidateUrl.startsWith("/") || isHostRelativeUrl(candidateUrl))
                if (lm != null && isValidMatchedUrl && lm.range.last < end) {
                    flushPlain(i)
                    val label = lm.groupValues[1]
                    val url = candidateUrl!!
                    val linkedAgentId = extractAgentIdFromDeepLink(url)
                    if (linkedAgentId != null) {
                        val cleanLabel = label.trim()
                        val resolvedBot = mentionLookup.findById(linkedAgentId)?.toSummary()
                            ?: (if (cleanLabel.isNotBlank()) mentionLookup.byNameLower[cleanLabel.lowercase()]?.toSummary() else null)
                            ?: AgentSummary(id = linkedAgentId, name = cleanLabel.ifBlank { linkedAgentId })
                        val key = "bot_link_${mentionCounter++}"
                        val inkColor = if (isUserBubble) textColor else BotHues.forAgent(resolvedBot, isDark).strong
                        outTargets[key] = MentionTarget(key, resolvedBot.name, resolvedBot, isEveryone = false)
                        val metaIdx = pushStringAnnotation(ROK_LINK_META_TAG, encodeLinkMeta(MarkdownLinkKind.BOT, url, cleanLabel.ifBlank { resolvedBot.name }))
                        val tapIdx = if (useLightweightLinkTags) pushStringAnnotation(ROK_LINK_TAP_TAG, encodeBotChipUrl(resolvedBot.id)) else -1
                        appendInlineContent(id = key, alternateText = "\uFFFD")
                        append('\u2060')
                        val botTextStyle = baseStyle.merge(
                            SpanStyle(
                                color = inkColor,
                                fontWeight = FontWeight.Medium
                            )
                        )
                        val labelStart = lm.range.first + 1
                        val labelEnd = labelStart + label.length
                        if (useLightweightLinkTags) {
                            parseRange(
                                start = labelStart,
                                end = labelEnd,
                                baseStyle = botTextStyle,
                                allowLinksAndFavicons = false
                            )
                            pop(tapIdx)
                        } else {
                            val botLinkStyle = TextLinkStyles(style = botTextStyle)
                            val botAnnotation = if (useUriHandler) {
                                LinkAnnotation.Url(
                                    url = encodeBotChipUrl(resolvedBot.id),
                                    styles = botLinkStyle,
                                    linkInteractionListener = null
                                )
                            } else {
                                LinkAnnotation.Clickable(
                                    tag = "bot:${resolvedBot.id}",
                                    styles = botLinkStyle,
                                    linkInteractionListener = {
                                        if (onClickBotChip != null) {
                                            onClickBotChip.invoke(resolvedBot)
                                        } else {
                                            onOpenUrl(url)
                                        }
                                    }
                                )
                            }
                            withLink(botAnnotation) {
                                parseRange(
                                    start = labelStart,
                                    end = labelEnd,
                                    baseStyle = botTextStyle,
                                    allowLinksAndFavicons = false
                                )
                            }
                        }
                        pop(metaIdx)
                        i = lm.range.last + 1
                        continue
                    }
                    val skillTarget = extractSkillLinkTarget(url)
                    if (skillTarget != null) {
                        val cleanLabel = label.trim().ifBlank { skillTarget.skillId }
                        val skillKey = "skill_chip_${skillCounter++}"
                        val skillBg = if (isUserBubble) textColor.copy(alpha = 0.16f) else Color(if (isDark) 0x33FFFFFF else 0x14000000)
                        val skillInk = textColor
                        outSkillIcons[skillKey] = SkillChipIconTarget(skillKey, url, skillTarget)
                        val metaIdx = pushStringAnnotation(ROK_LINK_META_TAG, encodeLinkMeta(MarkdownLinkKind.SKILL, url, cleanLabel))
                        val tapIdx = if (useLightweightLinkTags) pushStringAnnotation(ROK_LINK_TAP_TAG, url) else -1
                        appendInlineContent(id = skillKey, alternateText = "\uFFFD")
                        append('\u2060')
                        val skillSpanStyle = baseStyle.merge(
                            SpanStyle(
                                color = skillInk,
                                background = skillBg,
                                fontWeight = FontWeight.Medium
                            )
                        )
                        val labelStart = lm.range.first + 1
                        val labelEnd = labelStart + label.length
                        if (useLightweightLinkTags) {
                            parseRange(
                                start = labelStart,
                                end = labelEnd,
                                baseStyle = skillSpanStyle,
                                allowLinksAndFavicons = false
                            )
                            pop(tapIdx)
                        } else {
                            val skillStyles = TextLinkStyles(style = skillSpanStyle)
                            val skillAnnotation = if (useUriHandler) {
                                LinkAnnotation.Url(url = url, styles = skillStyles, linkInteractionListener = null)
                            } else {
                                LinkAnnotation.Clickable(
                                    tag = "skill:$url",
                                    styles = skillStyles,
                                    linkInteractionListener = { onOpenUrl(url) }
                                )
                            }
                            withLink(skillAnnotation) {
                                parseRange(
                                    start = labelStart,
                                    end = labelEnd,
                                    baseStyle = skillSpanStyle,
                                    allowLinksAndFavicons = false
                                )
                            }
                        }
                        pop(metaIdx)
                        i = lm.range.last + 1
                        continue
                    }
                    // Plugin-scoped links are hot-pluggable: render clickable ONLY when declared/active in pluginRuntime;
                    // otherwise gracefully degrade to clean non-clickable plain text without raw markdown syntax.
                    if (isPluginScopedUrl(url) && resolveActivePluginDeepLink(url, activePluginDeepLinks) == null) {
                        val labelStart = lm.range.first + 1
                        val labelEnd = labelStart + label.length
                        parseRange(
                            start = labelStart,
                            end = labelEnd,
                            baseStyle = baseStyle,
                            allowLinksAndFavicons = false
                        )
                        i = lm.range.last + 1
                        continue
                    }
                    val isMailtoTel = isMailtoOrTelUrl(url)
                    val isMsgJump = extractSandMessageId(url) != null
                    val metaKind = classifyMarkdownLinkKind(url)
                    val metaIdx = pushStringAnnotation(ROK_LINK_META_TAG, encodeLinkMeta(metaKind, url, label.trim().ifBlank { url }))
                    val tapIdx = if (useLightweightLinkTags) pushStringAnnotation(ROK_LINK_TAP_TAG, url) else -1
                    if (includeFavicons && !isMailtoTel && !isMsgJump) {
                        val favKey = "link_fav_${faviconCounter++}"
                        outFavicons[favKey] = buildLinkFaviconTarget(favKey, url, activePluginDeepLinks)
                        appendInlineContent(id = favKey, alternateText = "\uFFFD")
                        append('\u2060')
                    }
                    val mdLinkSpanStyle = baseStyle.merge(
                        SpanStyle(
                            color = linkColor,
                            fontWeight = FontWeight.Medium,
                            textDecoration = TextDecoration.Underline
                        )
                    )
                    val labelStart = lm.range.first + 1
                    val labelEnd = labelStart + label.length
                    if (useLightweightLinkTags) {
                        parseRange(
                            start = labelStart,
                            end = labelEnd,
                            baseStyle = mdLinkSpanStyle,
                            allowLinksAndFavicons = false
                        )
                        pop(tapIdx)
                    } else {
                        withLink(
                            LinkAnnotation.Url(
                                url = url,
                                styles = TextLinkStyles(style = mdLinkSpanStyle),
                                linkInteractionListener = if (useUriHandler) null else { _ -> onOpenUrl(url) }
                            )
                        ) {
                            parseRange(
                                start = labelStart,
                                end = labelEnd,
                                baseStyle = mdLinkSpanStyle,
                                allowLinksAndFavicons = false
                            )
                        }
                    }
                    pop(metaIdx)
                    i = lm.range.last + 1
                    continue
                }
            }

            // 1.5 Bare URL (https://, http://, rokbot://, rokbot://, rokbot-local://, sand://, canvas://, sand-workflow:, sand-skill:, sand-msg:)
            if (allowLinksAndFavicons &&
                (raw[i] == 'h' || raw[i] == 'g' || raw[i] == 'r' || raw[i] == 's' || raw[i] == 'c' ||
                    raw[i] == 'H' || raw[i] == 'G' || raw[i] == 'R' || raw[i] == 'S' || raw[i] == 'C') &&
                (i == 0 || !raw[i - 1].isLetterOrDigit())
            ) {
                val bare = BARE_URL_REGEX.matchAt(raw, i)
                if (bare != null && bare.range.first < end) {
                    val bounded = bare.value.take((end - i).coerceAtLeast(0))
                    val url = trimBareUrlPunctuation(bounded)
                    if (url.isNotEmpty()) {
                        flushPlain(i)
                        val linkedAgentId = extractAgentIdFromDeepLink(url)
                        if (linkedAgentId != null) {
                            val resolvedBot = mentionLookup.findById(linkedAgentId)?.toSummary()
                                ?: AgentSummary(id = linkedAgentId, name = linkedAgentId)
                            val key = "bot_link_${mentionCounter++}"
                            val inkColor = if (isUserBubble) textColor else BotHues.forAgent(resolvedBot, isDark).strong
                            outTargets[key] = MentionTarget(key, resolvedBot.name, resolvedBot, isEveryone = false)
                            val metaIdx = pushStringAnnotation(ROK_LINK_META_TAG, encodeLinkMeta(MarkdownLinkKind.BOT, url, resolvedBot.name))
                            val tapIdx = if (useLightweightLinkTags) pushStringAnnotation(ROK_LINK_TAP_TAG, encodeBotChipUrl(resolvedBot.id)) else -1
                            appendInlineContent(id = key, alternateText = "\uFFFD")
                            append('\u2060')
                            val botTextStyle = baseStyle.merge(
                                SpanStyle(
                                    color = inkColor,
                                    fontWeight = FontWeight.Medium
                                )
                            )
                            if (useLightweightLinkTags) {
                                withStyle(botTextStyle) {
                                    append(resolvedBot.name)
                                }
                                pop(tapIdx)
                            } else {
                                val botLinkStyle = TextLinkStyles(style = botTextStyle)
                                val botAnnotation = if (useUriHandler) {
                                    LinkAnnotation.Url(
                                        url = encodeBotChipUrl(resolvedBot.id),
                                        styles = botLinkStyle,
                                        linkInteractionListener = null
                                    )
                                } else {
                                    LinkAnnotation.Clickable(
                                        tag = "bot:${resolvedBot.id}",
                                        styles = botLinkStyle,
                                        linkInteractionListener = {
                                            if (onClickBotChip != null) {
                                                onClickBotChip.invoke(resolvedBot)
                                            } else {
                                                onOpenUrl(url)
                                            }
                                        }
                                    )
                                }
                                withLink(botAnnotation) {
                                    withStyle(botTextStyle) {
                                        append(resolvedBot.name)
                                    }
                                }
                            }
                            pop(metaIdx)
                            i += url.length
                            continue
                        }
                        val skillTarget = extractSkillLinkTarget(url)
                        if (skillTarget != null) {
                            val skillKey = "skill_chip_${skillCounter++}"
                            val skillBg = if (isUserBubble) textColor.copy(alpha = 0.16f) else Color(if (isDark) 0x33FFFFFF else 0x14000000)
                            val skillInk = textColor
                            outSkillIcons[skillKey] = SkillChipIconTarget(skillKey, url, skillTarget)
                            val metaIdx = pushStringAnnotation(ROK_LINK_META_TAG, encodeLinkMeta(MarkdownLinkKind.SKILL, url, skillTarget.skillId))
                            val tapIdx = if (useLightweightLinkTags) pushStringAnnotation(ROK_LINK_TAP_TAG, url) else -1
                            appendInlineContent(id = skillKey, alternateText = "\uFFFD")
                            append('\u2060')
                            val skillSpanStyle = baseStyle.merge(
                                SpanStyle(
                                    color = skillInk,
                                    background = skillBg,
                                    fontWeight = FontWeight.Medium
                                )
                            )
                            if (useLightweightLinkTags) {
                                withStyle(skillSpanStyle) {
                                    append(skillTarget.skillId)
                                }
                                pop(tapIdx)
                            } else {
                                val skillStyles = TextLinkStyles(style = skillSpanStyle)
                                val skillAnnotation = if (useUriHandler) {
                                    LinkAnnotation.Url(url = url, styles = skillStyles, linkInteractionListener = null)
                                } else {
                                    LinkAnnotation.Clickable(
                                        tag = "skill:$url",
                                        styles = skillStyles,
                                        linkInteractionListener = { onOpenUrl(url) }
                                    )
                                }
                                withLink(skillAnnotation) {
                                    withStyle(skillSpanStyle) {
                                        append(skillTarget.skillId)
                                    }
                                }
                            }
                            pop(metaIdx)
                            i += url.length
                            continue
                        }
                        if (isPluginScopedUrl(url) && resolveActivePluginDeepLink(url, activePluginDeepLinks) == null) {
                            withStyle(baseStyle) {
                                append(url)
                            }
                            i += url.length
                            continue
                        }
                        val isMsgJump = extractSandMessageId(url) != null
                        val metaIdx = pushStringAnnotation(ROK_LINK_META_TAG, encodeLinkMeta(classifyMarkdownLinkKind(url), url, url))
                        val tapIdx = if (useLightweightLinkTags) pushStringAnnotation(ROK_LINK_TAP_TAG, url) else -1
                        if (includeFavicons && !isMsgJump) {
                            val favKey = "link_fav_${faviconCounter++}"
                            outFavicons[favKey] = buildLinkFaviconTarget(favKey, url, activePluginDeepLinks)
                            appendInlineContent(id = favKey, alternateText = "\uFFFD")
                            append('\u2060')
                        }
                        val bareLinkSpanStyle = baseStyle.merge(
                            SpanStyle(
                                color = linkColor,
                                fontWeight = FontWeight.Medium,
                                textDecoration = TextDecoration.Underline
                            )
                        )
                        if (useLightweightLinkTags) {
                            withStyle(bareLinkSpanStyle) {
                                append(url)
                            }
                            pop(tapIdx)
                        } else {
                            withLink(
                                LinkAnnotation.Url(
                                    url = url,
                                    styles = TextLinkStyles(style = bareLinkSpanStyle),
                                    linkInteractionListener = if (useUriHandler) null else { _ -> onOpenUrl(url) }
                                )
                            ) {
                                withStyle(bareLinkSpanStyle) {
                                    append(url)
                                }
                            }
                        }
                        pop(metaIdx)
                        i += url.length
                        continue
                    }
                }
            }

            // 2. Bold **...** or __...__ (FontWeight.SemiBold, recursive inner spans)
            if ((raw.startsWith("**", i) || raw.startsWith("__", i)) && i + 2 < end) {
                val delim = raw.substring(i, i + 2)
                val validUnderOpen = delim != "__" || ((i == 0 || !raw[i - 1].isLetterOrDigit() && raw[i - 1] != '_') && raw.getOrNull(i + 2) != '_')
                if (validUnderOpen && !raw[i + 2].isWhitespace()) {
                    val close = findClosingDelim(raw, i + 2, end, delim, requireWordBoundary = delim == "__")
                    if (close > i + 2) {
                        flushPlain(i)
                        parseRange(
                            start = i + 2,
                            end = close,
                            baseStyle = baseStyle.merge(SpanStyle(fontWeight = FontWeight.SemiBold, color = baseStyle.color)),
                            allowLinksAndFavicons = allowLinksAndFavicons
                        )
                        i = close + 2
                        continue
                    }
                }
            }

            // 3. Strikethrough ~~...~~ (recursive inner spans)
            if (raw.startsWith("~~", i) && i + 2 < end && !raw[i + 2].isWhitespace()) {
                val close = findClosingDelim(raw, i + 2, end, "~~")
                if (close > i + 2) {
                    flushPlain(i)
                    parseRange(
                        start = i + 2,
                        end = close,
                        baseStyle = baseStyle.merge(
                            SpanStyle(
                                textDecoration = TextDecoration.LineThrough,
                                color = (if (baseStyle.color != Color.Unspecified) baseStyle.color else textColor).copy(alpha = 0.7f)
                            )
                        ),
                        allowLinksAndFavicons = allowLinksAndFavicons
                    )
                    i = close + 2
                    continue
                }
            }

            // 4. Official 0.93x inline code (soft neutral pill, letterSpacing = 0)
            //    When inline code wraps an active plugin-scoped route (e.g. `/plugins/agy-remote/c/<id>`),
            //    render it as a clickable friendly link chip instead of dead gray monospace text.
            if (raw[i] == '`') {
                val codeEnd = raw.indexOf('`', i + 1)
                if (codeEnd in (i + 1) until end) {
                    flushPlain(i)
                    val codeText = raw.substring(i + 1, codeEnd)
                    val trimmedCode = codeText.trim()
                    val matchedPluginCode = if (allowLinksAndFavicons && isPluginScopedUrl(trimmedCode)) {
                        resolveActivePluginDeepLink(trimmedCode, activePluginDeepLinks)
                    } else null
                    if (matchedPluginCode != null) {
                        val friendlyLabel = formatFriendlyPluginLinkLabel(matchedPluginCode, trimmedCode, isZh)
                        val metaIdx = pushStringAnnotation(ROK_LINK_META_TAG, encodeLinkMeta(classifyMarkdownLinkKind(trimmedCode), trimmedCode, friendlyLabel))
                        val tapIdx = if (useLightweightLinkTags) pushStringAnnotation(ROK_LINK_TAP_TAG, trimmedCode) else -1
                        if (includeFavicons) {
                            val favKey = "link_fav_${faviconCounter++}"
                            outFavicons[favKey] = buildLinkFaviconTarget(favKey, trimmedCode, activePluginDeepLinks)
                            appendInlineContent(id = favKey, alternateText = "\uFFFD")
                            append('\u2060')
                        }
                        val codeLinkSpanStyle = baseStyle.merge(
                            SpanStyle(
                                color = linkColor,
                                fontWeight = FontWeight.Medium,
                                textDecoration = TextDecoration.Underline
                            )
                        )
                        if (useLightweightLinkTags) {
                            withStyle(codeLinkSpanStyle) {
                                append(friendlyLabel)
                            }
                            pop(tapIdx)
                        } else {
                            withLink(
                                LinkAnnotation.Url(
                                    url = trimmedCode,
                                    styles = TextLinkStyles(style = codeLinkSpanStyle),
                                    linkInteractionListener = if (useUriHandler) null else { _ -> onOpenUrl(trimmedCode) }
                                )
                            ) {
                                append(friendlyLabel)
                            }
                        }
                        pop(metaIdx)
                    } else {
                        val codeBg = if (isUserBubble) textColor.copy(alpha = 0.14f) else {
                            if (isDark) Color.White.copy(alpha = 0.08f) else Color(0xFF000000).copy(alpha = 0.055f)
                        }
                        val codeFg = if (isUserBubble) textColor else {
                            if (isDark) Color(0xFFD4D4D8) else Color(0xFF52525B)
                        }
                        withStyle(
                            baseStyle.merge(
                                SpanStyle(
                                    fontFamily = FontFamily.Monospace,
                                    fontSize = inlineCodeSize,
                                    letterSpacing = 0.sp,
                                    color = codeFg,
                                    background = codeBg
                                )
                            )
                        ) {
                            append(codeText)
                        }
                    }
                    i = codeEnd + 1
                    continue
                }
            }

            // 5. Inline Math $...$
            if (raw[i] == '$' && i + 1 < end && !raw[i + 1].isWhitespace()) {
                val match = INLINE_MATH_REGEX.matchAt(raw, i)
                if (match != null && match.range.last < end && isLikelyInlineMathContent(match.groupValues[1])) {
                    flushPlain(i)
                    val expr = prettifyMathExpression(match.groupValues[1])
                    withStyle(
                        baseStyle.merge(
                            SpanStyle(
                                fontFamily = FontFamily.Serif,
                                fontStyle = FontStyle.Italic
                            )
                        )
                    ) {
                        append(expr)
                    }
                    i = match.range.last + 1
                    continue
                }
            }

            // 6. Italic *...* or _..._ (word-boundary guarded for _ so snake_case is preserved)
            if ((raw[i] == '*' || raw[i] == '_') && i + 1 < end && !raw[i + 1].isWhitespace()) {
                val ch = raw[i]
                val validUnderscoreOpen = ch != '_' || i == 0 || (!raw[i - 1].isLetterOrDigit() && raw[i - 1] != '_')
                if (validUnderscoreOpen && raw.getOrNull(i + 1) != ch && !(ch == '*' && raw.getOrNull(i - 1) == '*')) {
                    val close = findClosingDelim(raw, i + 1, end, ch.toString(), requireWordBoundary = ch == '_')
                    if (close > i + 1) {
                        flushPlain(i)
                        parseRange(
                            start = i + 1,
                            end = close,
                            baseStyle = baseStyle.merge(SpanStyle(fontStyle = FontStyle.Italic)),
                            allowLinksAndFavicons = allowLinksAndFavicons
                        )
                        i = close + 1
                        continue
                    }
                }
            }

            // 7. Lightweight inline 15.dp avatar + \u2060 + medium-weight Bot name (no @, no pill box)
            // Email-safe boundary check: ![a-zA-Z0-9] before @
            if (rangeHasAt && raw[i] == '@' && (i == 0 || !raw[i - 1].isAsciiAlnum())) {
                val afterAt = raw.substring(i + 1, end)
                val nameEntry = sortedAgentsByNameLen.firstOrNull { ag ->
                    afterAt.startsWith(ag.name, ignoreCase = true) &&
                        (afterAt.length == ag.name.length || !afterAt[ag.name.length].isLetterOrDigit())
                }
                val nameMatch = nameEntry?.toSummary()
                if (nameMatch != null) {
                    flushPlain(i)
                    val displayName = nameMatch.name
                    val key = "bot_chip_${mentionCounter++}"
                    val inkColor = when {
                        isUserBubble -> textColor
                        else -> BotHues.forAgent(nameMatch, isDark).strong
                    }
                    outTargets[key] = MentionTarget(key, displayName, nameMatch, isEveryone = false)
                    val tapIdx = if (useLightweightLinkTags) pushStringAnnotation(ROK_LINK_TAP_TAG, encodeBotChipUrl(nameMatch.id)) else -1
                    appendInlineContent(id = key, alternateText = "\uFFFD")
                    append('\u2060')
                    val mentionTextStyle = baseStyle.merge(
                        SpanStyle(
                            color = inkColor,
                            fontWeight = FontWeight.Medium
                        )
                    )
                    if (useLightweightLinkTags) {
                        withStyle(mentionTextStyle) {
                            append(displayName)
                        }
                        pop(tapIdx)
                    } else {
                        val mentionLinkStyles = TextLinkStyles(style = mentionTextStyle)
                        val mentionAnnotation = if (useUriHandler) {
                            LinkAnnotation.Url(
                                url = encodeBotChipUrl(nameMatch.id),
                                styles = mentionLinkStyles,
                                linkInteractionListener = null
                            )
                        } else {
                            LinkAnnotation.Clickable(
                                tag = "bot:${nameMatch.id}",
                                styles = mentionLinkStyles,
                                linkInteractionListener = { onClickBotChip?.invoke(nameMatch) }
                            )
                        }
                        withLink(mentionAnnotation) {
                            append(displayName)
                        }
                    }
                    i += 1 + nameMatch.name.length
                    continue
                }
                val tokenMatch = MENTION_TOKEN_REGEX.matchAt(raw, i)
                if (tokenMatch != null && tokenMatch.range.last < end) {
                    val token = tokenMatch.value
                    val handle = token.drop(1)
                    val isEveryone = handle.equals("everyone", ignoreCase = true) ||
                        handle.equals("all", ignoreCase = true) ||
                        handle == "所有人"
                    val matchedBot = if (!isEveryone) {
                        mentionLookup.findByIdOrName(handle)?.toSummary()
                    } else null
                    if (isEveryone || matchedBot != null) {
                        flushPlain(i)
                        val displayName = matchedBot?.name?.takeIf { it.isNotBlank() } ?: handle
                        val key = "bot_chip_${mentionCounter++}"
                        val inkColor = when {
                            isUserBubble -> textColor
                            matchedBot != null -> BotHues.forAgent(matchedBot, isDark).strong
                            else -> linkColor
                        }
                        outTargets[key] = MentionTarget(key, displayName, matchedBot, isEveryone = isEveryone)
                        if (matchedBot != null) {
                            val tapIdx = if (useLightweightLinkTags) pushStringAnnotation(ROK_LINK_TAP_TAG, encodeBotChipUrl(matchedBot.id)) else -1
                            appendInlineContent(id = key, alternateText = "\uFFFD")
                            append('\u2060')
                            val mentionTextStyle = baseStyle.merge(
                                SpanStyle(
                                    color = inkColor,
                                    fontWeight = FontWeight.Medium
                                )
                            )
                            if (useLightweightLinkTags) {
                                withStyle(mentionTextStyle) {
                                    append(displayName)
                                }
                                pop(tapIdx)
                            } else {
                                val mentionLinkStyles = TextLinkStyles(style = mentionTextStyle)
                                val mentionAnnotation = if (useUriHandler) {
                                    LinkAnnotation.Url(
                                        url = encodeBotChipUrl(matchedBot.id),
                                        styles = mentionLinkStyles,
                                        linkInteractionListener = null
                                    )
                                } else {
                                    LinkAnnotation.Clickable(
                                        tag = "bot:${matchedBot.id}",
                                        styles = mentionLinkStyles,
                                        linkInteractionListener = { onClickBotChip?.invoke(matchedBot) }
                                    )
                                }
                                withLink(mentionAnnotation) {
                                    append(displayName)
                                }
                            }
                        } else {
                            appendInlineContent(id = key, alternateText = "\uFFFD")
                            append('\u2060')
                            withStyle(baseStyle.merge(SpanStyle(color = inkColor, fontWeight = FontWeight.Medium))) {
                                append(displayName)
                            }
                        }
                        i = tokenMatch.range.last + 1
                        continue
                    }
                }
            }

            // 8. Bare relative plugin routes (e.g. /plugins/agy-remote/c/<id>) when plugin is enabled
            if (allowLinksAndFavicons && activePluginDeepLinks.isNotEmpty() && raw[i] == '/') {
                val prevCh = raw.getOrNull(i - 1)
                val validBoundary = prevCh == null || prevCh.isWhitespace() || prevCh in "(:;，。；：、（）「」『』【】\"'"
                if (validBoundary) {
                    val pm = BARE_PLUGIN_PATH_REGEX.matchAt(raw, i)
                    if (pm != null && pm.range.last < end) {
                        val candidate = pm.value.trimEnd('.', ',', ';', ':', ')', '。', '，', '；', '：', '）')
                        val matched = resolveActivePluginDeepLink(candidate, activePluginDeepLinks)
                        if (matched != null) {
                            flushPlain(i)
                            val friendlyLabel = formatFriendlyPluginLinkLabel(matched, candidate, isZh)
                            val metaIdx = pushStringAnnotation(ROK_LINK_META_TAG, encodeLinkMeta(classifyMarkdownLinkKind(candidate), candidate, friendlyLabel))
                            val tapIdx = if (useLightweightLinkTags) pushStringAnnotation(ROK_LINK_TAP_TAG, candidate) else -1
                            if (includeFavicons) {
                                val favKey = "link_fav_${faviconCounter++}"
                                outFavicons[favKey] = buildLinkFaviconTarget(favKey, candidate, activePluginDeepLinks)
                                appendInlineContent(id = favKey, alternateText = "\uFFFD")
                                append('\u2060')
                            }
                            val pluginLinkSpanStyle = baseStyle.merge(
                                SpanStyle(
                                    color = linkColor,
                                    fontWeight = FontWeight.Medium,
                                    textDecoration = TextDecoration.Underline
                                )
                            )
                            if (useLightweightLinkTags) {
                                withStyle(pluginLinkSpanStyle) {
                                    append(friendlyLabel)
                                }
                                pop(tapIdx)
                            } else {
                                withLink(
                                    LinkAnnotation.Url(
                                        url = candidate,
                                        styles = TextLinkStyles(style = pluginLinkSpanStyle),
                                        linkInteractionListener = if (useUriHandler) null else { _ -> onOpenUrl(candidate) }
                                    )
                                ) {
                                    append(friendlyLabel)
                                }
                            }
                            pop(metaIdx)
                            i += candidate.length
                            continue
                        }
                    }
                }
            }

            if (runStart < 0) runStart = i
            i++
        }
        flushPlain(end)
    }

    parseRange(0, raw.length, SpanStyle(color = textColor), allowLinksAndFavicons = true)
}

internal fun resolveCodeBlockControlHighlighted(enabled: Boolean): Boolean = enabled

/**
 * Minimal CodeBlock: quaternaryFill, r = 8.dp, NO header bar, NO border, 8v/12h pad,
 * 14/20 textSecondary soft-wrapping + top-right 34x34.dp icon copy (no streaming cursor).
 */
@Composable
private fun CodeBlockCard(
    lang: String,
    code: String,
    findQuery: String = "",
    isActiveFindEntry: Boolean = false,
    activeOccurrenceIndex: Int = 0
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val haptics = rememberRokBotHaptics()
    var copied by remember { mutableStateOf(false) }
    var wordWrap by remember { mutableStateOf(true) }
    var showLineNumbers by remember { mutableStateOf(false) }

    LaunchedEffect(copied) {
        if (copied) {
            delay(1800L)
            copied = false
        }
    }

    val baseStyle = SandChatType.codeBlock(colors.textSecondary)
    val highlighted = remember(code, lang, findQuery, isActiveFindEntry, activeOccurrenceIndex, colors.isDark, colors.textSecondary, showLineNumbers) {
        val syntaxHighlighted = CodeHighlighter.highlight(code, lang, isDark = colors.isDark)
        val baseAnnotated = if (findQuery.isNotEmpty()) {
            applyFindHighlights(syntaxHighlighted, findQuery, isActiveFindEntry, activeOccurrenceIndex)
        } else {
            syntaxHighlighted
        }
        if (showLineNumbers) {
            prependCodeLineNumbers(baseAnnotated, colors.textMuted)
        } else {
            baseAnnotated
        }
    }

    val normLang = remember(lang) { lang.trim().lowercase() }
    val supportsPreview = remember(normLang, code) {
        (normLang == "html" || normLang == "htm" || normLang == "svg") && code.isNotBlank()
    }
    var showPreviewDialog by remember { mutableStateOf(false) }
    val hScrollState = rememberScrollState()

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(sand.quaternaryFill)
    ) {
        // Compact Code Header bar with language label, Wrap, # (line numbers), optional Preview, and Copy
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(start = 12.dp, end = 6.dp, top = 5.dp, bottom = 2.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(4.dp)
        ) {
            Text(
                text = normLang.ifBlank { "code" },
                color = colors.textMuted,
                fontSize = 11.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                modifier = Modifier.weight(1f)
            )
            Surface(
                onClick = {
                    haptics.tick()
                    showLineNumbers = !showLineNumbers
                },
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = if (resolveCodeBlockControlHighlighted(showLineNumbers)) colors.blueAccent.copy(alpha = 0.16f) else Color.Transparent,
                border = BorderStroke(0.6.dp, if (resolveCodeBlockControlHighlighted(showLineNumbers)) colors.blueAccent.copy(alpha = 0.45f) else sand.strokeSoft)
            ) {
                Text(
                    text = "#",
                    color = if (resolveCodeBlockControlHighlighted(showLineNumbers)) colors.blueAccent else colors.textSecondary,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp)
                )
            }
            Surface(
                onClick = {
                    haptics.tick()
                    wordWrap = !wordWrap
                },
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = if (resolveCodeBlockControlHighlighted(wordWrap)) colors.blueAccent.copy(alpha = 0.16f) else Color.Transparent,
                border = BorderStroke(0.6.dp, if (resolveCodeBlockControlHighlighted(wordWrap)) colors.blueAccent.copy(alpha = 0.45f) else sand.strokeSoft)
            ) {
                Text(
                    text = tr("换行", "Wrap"),
                    color = if (resolveCodeBlockControlHighlighted(wordWrap)) colors.blueAccent else colors.textSecondary,
                    fontSize = 10.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp)
                )
            }
            if (supportsPreview) {
                Surface(
                    onClick = {
                        haptics.tick()
                        showPreviewDialog = true
                    },
                    shape = RoundedCornerShape(RokBotRadius.pill),
                    color = colors.bgCard.copy(alpha = 0.88f),
                    border = BorderStroke(0.6.dp, sand.strokeSoft)
                ) {
                    Text(
                        text = tr("预览", "Preview"),
                        color = colors.blueAccent,
                        fontSize = 10.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.padding(horizontal = 7.dp, vertical = 3.dp)
                    )
                }
            }
            Box(
                modifier = Modifier
                    .size(28.dp)
                    .clip(RoundedCornerShape(8.dp))
                    .clickable {
                        haptics.tick()
                        copyToClipboard(context, code)
                        copied = true
                        Toast.makeText(context, if (isZh) "已复制" else "Copied", Toast.LENGTH_SHORT).show()
                    },
                contentAlignment = Alignment.Center
            ) {
                AnimatedContent(targetState = copied, label = "code_copy_icon") { isCopied ->
                    Icon(
                        imageVector = if (isCopied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                        contentDescription = "Copy code",
                        tint = if (isCopied) colors.success else colors.textSecondary,
                        modifier = Modifier.size(15.dp)
                    )
                }
            }
        }
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .then(if (wordWrap) Modifier else Modifier.horizontalScroll(hScrollState))
        ) {
            Text(
                text = highlighted,
                style = baseStyle,
                softWrap = wordWrap,
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 12.dp, end = 12.dp, top = 4.dp, bottom = 10.dp)
            )
        }
    }

    if (showPreviewDialog) {
        SandboxedHtmlSvgPreviewDialog(
            code = code,
            isSvg = normLang == "svg",
            onDismiss = { showPreviewDialog = false }
        )
    }
}

internal fun formatCodeWithLineNumbers(code: String): String {
    val lines = code.split('\n')
    val width = lines.size.toString().length.coerceAtLeast(2)
    return lines.mapIndexed { idx, line ->
        "${(idx + 1).toString().padStart(width)} | $line"
    }.joinToString("\n")
}

private fun prependCodeLineNumbers(
    highlighted: androidx.compose.ui.text.AnnotatedString,
    gutterColor: Color
): androidx.compose.ui.text.AnnotatedString {
    val raw = highlighted.text
    val lineStarts = buildList {
        add(0)
        raw.forEachIndexed { idx, ch ->
            if (ch == '\n') add(idx + 1)
        }
    }
    val totalLines = lineStarts.size
    val width = totalLines.toString().length.coerceAtLeast(2)
    return androidx.compose.ui.text.buildAnnotatedString {
        lineStarts.forEachIndexed { lineIdx, start ->
            val end = if (lineIdx + 1 < lineStarts.size) lineStarts[lineIdx + 1] else raw.length
            val prefix = "${(lineIdx + 1).toString().padStart(width)}  "
            pushStyle(androidx.compose.ui.text.SpanStyle(color = gutterColor))
            append(prefix)
            pop()
            append(highlighted.subSequence(start, end))
        }
    }
}

internal fun sanitizeUntrustedPreviewMarkup(raw: String): String {
    if (raw.isBlank()) return ""
    val dangerousBlockPatterns = listOf(
        Regex("(?is)<script\\b[^>]*>.*?</script\\s*>"),
        Regex("(?is)<foreignObject\\b[^>]*>.*?</foreignObject\\s*>"),
        Regex("(?is)<iframe\\b[^>]*>.*?</iframe\\s*>"),
        Regex("(?is)<object\\b[^>]*>.*?</object\\s*>"),
        Regex("(?is)<embed\\b[^>]*>.*?</embed\\s*>")
    )
    val dangerousTagPattern = Regex("(?is)</?(?:script|foreignObject|iframe|object|embed|base|meta)\\b[^>]*>")
    val eventHandlerPattern = Regex("""(?is)(?<=[\s</"'`])on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|`[^`]*`|[^\s>]+)""")
    val fallbackEventPattern = Regex("(?i)\\bon[a-z0-9_-]+\\s*=")
    val unsafeUriSchemePattern = Regex("(?i)\\b(?:javascript|vbscript)\\s*:")

    var cleaned = raw
    for (pass in 0 until 5) {
        val before = cleaned
        for (pat in dangerousBlockPatterns) {
            cleaned = pat.replace(cleaned, "")
        }
        cleaned = dangerousTagPattern.replace(cleaned, "")
        cleaned = eventHandlerPattern.replace(cleaned, "")
        cleaned = fallbackEventPattern.replace(cleaned, "data-blocked-")
        cleaned = unsafeUriSchemePattern.replace(cleaned, "blocked:")
        if (cleaned == before) break
    }
    return cleaned
}

internal fun buildSandboxedPreviewHtml(code: String, isSvg: Boolean, isDark: Boolean): String {
    val bg = if (isDark) "#141414" else "#FCFCFC"
    val fg = if (isDark) "#F5F5F7" else "#141414"
    val safeCode = sanitizeUntrustedPreviewMarkup(code)
    val bodyContent = if (isSvg && !safeCode.contains("<html", ignoreCase = true)) {
        """<div style="display:flex;justify-content:center;align-items:flex-start;padding:12px;">$safeCode</div>"""
    } else {
        safeCode
    }
    return """
        <!DOCTYPE html>
        <html>
        <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=4,user-scalable=yes">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">
        <style>
          html, body { margin:0; padding:12px; background:$bg; color:$fg; font-family:-apple-system, Roboto, sans-serif; }
          svg, img { max-width:100%; height:auto; }
        </style>
        </head>
        <body>$bodyContent</body>
        </html>
    """.trimIndent()
}

@Composable
private fun SandboxedHtmlSvgPreviewDialog(
    code: String,
    isSvg: Boolean,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val htmlDoc = remember(code, isSvg, colors.isDark) {
        buildSandboxedPreviewHtml(code, isSvg, colors.isDark)
    }
    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)
    ) {
        BackHandler { onDismiss() }
        Surface(
            modifier = Modifier.fillMaxSize(),
            color = colors.bgPaper
        ) {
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
                        text = if (isSvg) tr("SVG 沙盒预览", "SVG Sandboxed Preview") else tr("HTML 沙盒预览", "HTML Sandboxed Preview"),
                        color = colors.textPrimary,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.weight(1f)
                    )
                }
                HorizontalDivider(thickness = RokBotSize.divider, color = colors.border)
                AndroidView(
                    factory = { ctx ->
                        WebView(ctx).apply {
                            setBackgroundColor(android.graphics.Color.TRANSPARENT)
                            settings.apply {
                                javaScriptEnabled = false
                                setSupportMultipleWindows(false)
                                allowFileAccess = false
                                allowContentAccess = false
                                domStorageEnabled = false
                                builtInZoomControls = true
                                displayZoomControls = false
                                useWideViewPort = true
                                loadWithOverviewMode = true
                            }
                            webViewClient = object : WebViewClient() {
                                override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean = true
                                override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
                                    val url = request?.url?.toString().orEmpty()
                                    if (url == "about:blank" || url.startsWith("data:")) return null
                                    return WebResourceResponse("text/plain", "utf-8", null)
                                }
                            }
                            loadDataWithBaseURL(null, htmlDoc, "text/html", "UTF-8", null)
                        }
                    },
                    update = { wv ->
                        val key = "${colors.isDark}:${isSvg}:${code.hashCode()}"
                        if (wv.tag != key) {
                            wv.tag = key
                            wv.loadDataWithBaseURL(null, htmlDoc, "text/html", "UTF-8", null)
                        }
                    },
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                )
            }
        }
    }
}

/**
 * Sandboxed offline SVG diagram card for completed ` ```mermaid ` code blocks + tap lightbox.
 */
@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun MermaidDiagramCard(code: String) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val haptics = rememberRokBotHaptics()
    var showLightbox by remember { mutableStateOf(false) }

    val htmlDoc = remember(code, colors.isDark) {
        buildMermaidSvgHtml(code, isDark = colors.isDark)
    }

    Surface(
        shape = RoundedCornerShape(14.dp),
        color = sand.quaternaryFill,
        border = BorderStroke(0.6.dp, sand.strokeSoft),
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .clickable {
                haptics.tick()
                showLightbox = true
            }
    ) {
        Box(modifier = Modifier.fillMaxWidth()) {
            val webViewReady = rememberScrollSettledWebViewReady(htmlDoc, settleMs = 140L)
            if (webViewReady) {
                AndroidView(
                    factory = { ctx ->
                        createSandboxedSvgWebView(ctx).apply {
                            loadDataWithBaseURL("about:blank", htmlDoc, "text/html", "UTF-8", null)
                        }
                    },
                    update = { wv ->
                        val key = "${colors.isDark}:${code.hashCode()}"
                        if (wv.tag != key) {
                            wv.tag = key
                            wv.loadDataWithBaseURL("about:blank", htmlDoc, "text/html", "UTF-8", null)
                        }
                    },
                    onRelease = { wv ->
                        wv.stopLoading()
                        wv.destroy()
                    },
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 140.dp, max = 260.dp)
                )
            } else {
                Spacer(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(160.dp)
                )
            }
            Surface(
                onClick = {
                    haptics.tick()
                    showLightbox = true
                },
                shape = CircleShape,
                color = sand.bgCardOpaque.copy(alpha = 0.90f),
                border = BorderStroke(0.5.dp, sand.strokeSoft),
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(8.dp)
                    .size(28.dp)
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = Icons.Rounded.OpenInFull,
                        contentDescription = tr("放大图表", "Expand diagram"),
                        tint = colors.textSecondary,
                        modifier = Modifier.size(14.dp)
                    )
                }
            }
        }
    }

    if (showLightbox) {
        MermaidLightboxDialog(
            code = code,
            htmlDoc = htmlDoc,
            onDismiss = { showLightbox = false }
        )
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun MermaidLightboxDialog(
    code: String,
    htmlDoc: String,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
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
                        text = tr("流程图预览", "Diagram"),
                        color = colors.textPrimary,
                        fontSize = 17.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.weight(1f)
                    )
                    TextButton(onClick = {
                        haptics.tick()
                        copyToClipboard(context, code)
                        Toast.makeText(context, if (isZh) "已复制 Mermaid 源码" else "Copied Mermaid source", Toast.LENGTH_SHORT).show()
                    }) {
                        Icon(Icons.Rounded.ContentCopy, contentDescription = null, modifier = Modifier.size(16.dp), tint = colors.blueAccent)
                        Spacer(Modifier.width(4.dp))
                        Text(tr("复制源码", "Copy Source"), color = colors.blueAccent)
                    }
                }
                HorizontalDivider(thickness = 0.6.dp, color = sand.strokeSoft)
                AndroidView(
                    factory = { ctx ->
                        createSandboxedSvgWebView(ctx, zoomable = true).apply {
                            loadDataWithBaseURL("about:blank", htmlDoc, "text/html", "UTF-8", null)
                        }
                    },
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                )
            }
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
private fun createSandboxedSvgWebView(context: android.content.Context, zoomable: Boolean = false): WebView {
    return WebView(context).apply {
        setBackgroundColor(android.graphics.Color.TRANSPARENT)
        settings.javaScriptEnabled = true
        settings.setSupportMultipleWindows(false)
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.domStorageEnabled = false
        settings.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        settings.builtInZoomControls = zoomable
        settings.displayZoomControls = false
        settings.setSupportZoom(zoomable)
        webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean = true
            override fun shouldInterceptRequest(view: WebView?, request: WebResourceRequest?): WebResourceResponse? {
                val url = request?.url?.toString().orEmpty()
                if (url.startsWith("about:") || url.startsWith("data:")) return null
                return WebResourceResponse("text/plain", "UTF-8", ByteArrayInputStream(ByteArray(0)))
            }
        }
    }
}

fun formatTableAsCsv(table: MarkdownBlock.Table): String {
    fun escapeCsv(cell: String): String {
        val clean = cell.replace("\r\n", " ").replace("\n", " ")
        return if (clean.contains(',') || clean.contains('"')) {
            "\"${clean.replace("\"", "\"\"")}\""
        } else {
            clean
        }
    }
    return buildString {
        if (table.headers.isNotEmpty()) {
            appendLine(table.headers.joinToString(",") { escapeCsv(it) })
        }
        table.rows.forEach { row ->
            appendLine(row.joinToString(",") { escapeCsv(it) })
        }
    }.trimEnd()
}

fun formatTableAsMarkdown(table: MarkdownBlock.Table): String {
    val colCount = maxOf(table.headers.size, table.rows.maxOfOrNull { it.size } ?: 0).coerceAtLeast(1)
    fun rowLine(cells: List<String>): String =
        "| " + (0 until colCount).joinToString(" | ") { c -> cells.getOrElse(c) { "" }.replace("|", "\\|") } + " |"
    val sepLine = "| " + (0 until colCount).joinToString(" | ") { c ->
        when (table.alignments.getOrElse(c) { TableAlign.LEFT }) {
            TableAlign.CENTER -> ":---:"
            TableAlign.RIGHT -> "---:"
            TableAlign.LEFT -> "---"
        }
    } + " |"
    return buildString {
        appendLine(rowLine(table.headers))
        appendLine(sepLine)
        table.rows.forEach { r -> appendLine(rowLine(r)) }
    }.trimEnd()
}

fun formatFirstMarkdownTable(raw: String): String? {
    val firstTable = RokBotMarkdownParser.parseBlocks(raw).filterIsInstance<MarkdownBlock.Table>().firstOrNull()
        ?: return null
    return formatTableAsCsv(firstTable)
}

fun formatFirstMarkdownTableAsMarkdown(raw: String): String? {
    val firstTable = RokBotMarkdownParser.parseBlocks(raw).filterIsInstance<MarkdownBlock.Table>().firstOrNull()
        ?: return null
    return formatTableAsMarkdown(firstTable)
}

internal fun resolveTableColumnAlignment(table: MarkdownBlock.Table, colIdx: Int): TableAlign {
    val explicit = table.explicitAlignments.getOrElse(colIdx) { false }
    val declared = table.alignments.getOrElse(colIdx) { TableAlign.LEFT }
    if (explicit) return declared
    val bodyCells = table.rows.mapNotNull { r -> r.getOrNull(colIdx)?.trim()?.takeIf { it.isNotEmpty() } }
    if (bodyCells.isNotEmpty() && bodyCells.all { NUMERIC_CELL_REGEX.matches(it) }) {
        return TableAlign.RIGHT
    }
    return declared
}

internal fun computeTableColumnWidths(
    intrinsicCellWidths: List<List<Int>>,
    colCount: Int,
    minColWidthPx: Int,
    maxColWidthPx: Int,
    dividerPx: Int,
    minTotalWidthPx: Int = 0
): IntArray {
    if (colCount <= 0) return IntArray(0)
    val safeMin = minColWidthPx.coerceAtLeast(0)
    val safeMax = maxColWidthPx.coerceAtLeast(safeMin)
    val safeDivider = dividerPx.coerceAtLeast(0)
    val widths = IntArray(colCount) { c ->
        var rawMax = 0
        for (row in intrinsicCellWidths) {
            val candidate = row.getOrElse(c) { 0 }.coerceAtLeast(0)
            if (candidate > rawMax) rawMax = candidate
        }
        rawMax.coerceIn(safeMin, safeMax)
    }
    if (minTotalWidthPx > 0) {
        val dividersTotal = safeDivider * (colCount - 1)
        val naturalTotal = widths.sum() + dividersTotal
        if (naturalTotal < minTotalWidthPx) {
            val extra = minTotalWidthPx - naturalTotal
            val currentSum = widths.sum()
            if (currentSum == 0) {
                val base = extra / colCount
                val remainder = extra % colCount
                for (c in 0 until colCount) {
                    widths[c] = base
                }
                widths[colCount - 1] += remainder
            } else {
                var allocated = 0
                for (c in 0 until colCount) {
                    val share = ((extra.toLong() * widths[c].toLong()) / currentSum.toLong()).toInt()
                    widths[c] += share
                    allocated += share
                }
                widths[colCount - 1] += extra - allocated
            }
        }
    }
    return widths
}

internal fun resolveTableMinTotalWidthPx(
    explicitMinTotalWidthPx: Int,
    fallbackWidthPx: Int
): Int = if (explicitMinTotalWidthPx > 0) {
    explicitMinTotalWidthPx
} else {
    fallbackWidthPx.takeIf { it != Constraints.Infinity && it > 0 } ?: 0
}

internal class MarkdownTableGridGeometry {
    var colOffsets: IntArray = IntArray(0)
    var colWidths: IntArray = IntArray(0)
    var rowOffsets: IntArray = IntArray(0)
    var rowHeights: IntArray = IntArray(0)
    var contentWidth: Int = 0
    var contentHeight: Int = 0
    var hasGeometry: Boolean = false
    var version: Int = 0
        private set

    fun update(
        newColOffsets: IntArray,
        newColWidths: IntArray,
        newRowOffsets: IntArray,
        newRowHeights: IntArray,
        newContentWidth: Int,
        newContentHeight: Int
    ) {
        val changed =
            version == 0 ||
                contentWidth != newContentWidth ||
                contentHeight != newContentHeight ||
                !colOffsets.contentEquals(newColOffsets) ||
                !colWidths.contentEquals(newColWidths) ||
                !rowOffsets.contentEquals(newRowOffsets) ||
                !rowHeights.contentEquals(newRowHeights)
        if (!changed) return
        colOffsets = newColOffsets
        colWidths = newColWidths
        rowOffsets = newRowOffsets
        rowHeights = newRowHeights
        contentWidth = newContentWidth
        contentHeight = newContentHeight
        hasGeometry = newContentWidth > 0 && newContentHeight > 0 && newColOffsets.isNotEmpty() && newRowOffsets.isNotEmpty()
        version += 1
    }
}

internal class MarkdownTableGridMeasurePolicy(
    private val rowCount: Int,
    private val colCount: Int,
    private val minColWidthPx: Int,
    private val maxColWidthPx: Int,
    private val dividerPx: Int,
    private val minTotalWidthPx: Int,
    private val geometry: MarkdownTableGridGeometry
) : MeasurePolicy {

    override fun MeasureScope.measure(
        measurables: List<Measurable>,
        constraints: Constraints
    ): MeasureResult {
        val cellCount = rowCount * colCount
        if (cellCount == 0 || measurables.size < cellCount) {
            geometry.update(IntArray(0), IntArray(0), IntArray(0), IntArray(0), 0, 0)
            return layout(0, 0) {}
        }
        val effectiveMinTotalWidthPx = resolveTableMinTotalWidthPx(
            explicitMinTotalWidthPx = minTotalWidthPx,
            fallbackWidthPx = constraints.minWidth
        )
        val intrinsicWidths = List(rowCount) { r ->
            List(colCount) { c ->
                measurables[r * colCount + c].maxIntrinsicWidth(Constraints.Infinity)
            }
        }
        val colWidths = computeTableColumnWidths(
            intrinsicCellWidths = intrinsicWidths,
            colCount = colCount,
            minColWidthPx = minColWidthPx,
            maxColWidthPx = maxColWidthPx,
            dividerPx = dividerPx,
            minTotalWidthPx = effectiveMinTotalWidthPx
        )
        val placeables = Array(rowCount) { r ->
            Array(colCount) { c ->
                val colWidth = colWidths[c]
                measurables[r * colCount + c].measure(
                    Constraints(
                        minWidth = colWidth,
                        maxWidth = colWidth,
                        minHeight = 0,
                        maxHeight = Constraints.Infinity
                    )
                )
            }
        }
        val rowHeights = IntArray(rowCount) { r ->
            var maxHeight = 0
            for (c in 0 until colCount) {
                val h = placeables[r][c].height
                if (h > maxHeight) maxHeight = h
            }
            maxHeight
        }
        val colOffsets = IntArray(colCount)
        var x = 0
        for (c in 0 until colCount) {
            colOffsets[c] = x
            x += colWidths[c] + dividerPx
        }
        val totalWidth = x - dividerPx
        val rowOffsets = IntArray(rowCount)
        var y = 0
        for (r in 0 until rowCount) {
            rowOffsets[r] = y
            y += rowHeights[r] + dividerPx
        }
        val totalHeight = y - dividerPx
        geometry.update(colOffsets, colWidths, rowOffsets, rowHeights, totalWidth, totalHeight)
        val width = constraints.constrainWidth(totalWidth)
        val height = constraints.constrainHeight(totalHeight)
        return layout(width, height) {
            for (r in 0 until rowCount) {
                val rowTop = rowOffsets[r]
                val rowHeight = rowHeights[r]
                for (c in 0 until colCount) {
                    val placeable = placeables[r][c]
                    placeable.place(
                        x = colOffsets[c],
                        y = rowTop + (rowHeight - placeable.height) / 2
                    )
                }
            }
        }
    }

    override fun IntrinsicMeasureScope.minIntrinsicWidth(
        measurables: List<IntrinsicMeasurable>,
        height: Int
    ): Int = computeIntrinsicWidth(measurables, height)

    override fun IntrinsicMeasureScope.maxIntrinsicWidth(
        measurables: List<IntrinsicMeasurable>,
        height: Int
    ): Int = computeIntrinsicWidth(measurables, height)

    override fun IntrinsicMeasureScope.minIntrinsicHeight(
        measurables: List<IntrinsicMeasurable>,
        width: Int
    ): Int = computeIntrinsicHeight(measurables, width)

    override fun IntrinsicMeasureScope.maxIntrinsicHeight(
        measurables: List<IntrinsicMeasurable>,
        width: Int
    ): Int = computeIntrinsicHeight(measurables, width)

    private fun computeIntrinsicWidth(
        measurables: List<IntrinsicMeasurable>,
        height: Int
    ): Int {
        if (rowCount <= 0 || colCount <= 0 || measurables.size < rowCount * colCount) return 0
        val intrinsicWidths = List(rowCount) { r ->
            List(colCount) { c ->
                measurables[r * colCount + c].maxIntrinsicWidth(height).coerceAtLeast(0)
            }
        }
        val colWidths = computeTableColumnWidths(
            intrinsicCellWidths = intrinsicWidths,
            colCount = colCount,
            minColWidthPx = minColWidthPx,
            maxColWidthPx = maxColWidthPx,
            dividerPx = dividerPx,
            minTotalWidthPx = minTotalWidthPx
        )
        return colWidths.sum() + dividerPx * (colCount - 1)
    }

    private fun computeIntrinsicHeight(
        measurables: List<IntrinsicMeasurable>,
        width: Int
    ): Int {
        if (rowCount <= 0 || colCount <= 0 || measurables.size < rowCount * colCount) return 0
        val intrinsicWidths = List(rowCount) { r ->
            List(colCount) { c ->
                measurables[r * colCount + c].maxIntrinsicWidth(Constraints.Infinity).coerceAtLeast(0)
            }
        }
        val effectiveMinTotalWidthPx = resolveTableMinTotalWidthPx(
            explicitMinTotalWidthPx = minTotalWidthPx,
            fallbackWidthPx = width
        )
        val colWidths = computeTableColumnWidths(
            intrinsicCellWidths = intrinsicWidths,
            colCount = colCount,
            minColWidthPx = minColWidthPx,
            maxColWidthPx = maxColWidthPx,
            dividerPx = dividerPx,
            minTotalWidthPx = effectiveMinTotalWidthPx
        )
        var totalHeight = 0
        for (r in 0 until rowCount) {
            var maxHeight = 0
            for (c in 0 until colCount) {
                val h = measurables[r * colCount + c].maxIntrinsicHeight(colWidths[c])
                if (h > maxHeight) maxHeight = h
            }
            totalHeight += maxHeight
        }
        return totalHeight + dividerPx * (rowCount - 1)
    }
}

@Composable
private fun MarkdownTableGrid(
    table: MarkdownBlock.Table,
    resolvedAlignments: List<TableAlign>,
    textColor: Color,
    dividerColor: Color,
    minColWidth: Dp = 72.dp,
    maxColWidth: Dp = 240.dp,
    minTotalWidthPx: Int = 0,
    allAgents: List<AgentSummary> = emptyList(),
    gatewayUrl: String? = null,
    onClickBotChip: ((AgentSummary) -> Unit)? = null,
    findQuery: String = "",
    isActiveFindEntry: Boolean = false,
    activeOccurrenceIndex: Int = 0,
    modifier: Modifier = Modifier
) {
    val hasHeaders = table.headers.isNotEmpty()
    val colCount = maxOf(table.headers.size, table.rows.maxOfOrNull { it.size } ?: 0)
    val rowCount = (if (hasHeaders) 1 else 0) + table.rows.size
    if (rowCount == 0 || colCount == 0) return

    val density = LocalDensity.current
    val dividerThickness = 0.6.dp
    val dividerPx = with(density) { dividerThickness.roundToPx().coerceAtLeast(1) }
    val minColWidthPx = with(density) { minColWidth.roundToPx() }
    val maxColWidthPx = with(density) { maxColWidth.roundToPx() }.coerceAtLeast(minColWidthPx)
    val geometry = remember { MarkdownTableGridGeometry() }
    val measurePolicy = remember(
        geometry,
        rowCount,
        colCount,
        minColWidthPx,
        maxColWidthPx,
        dividerPx,
        minTotalWidthPx
    ) {
        MarkdownTableGridMeasurePolicy(
            rowCount = rowCount,
            colCount = colCount,
            minColWidthPx = minColWidthPx,
            maxColWidthPx = maxColWidthPx,
            dividerPx = dividerPx,
            minTotalWidthPx = minTotalWidthPx,
            geometry = geometry
        )
    }

    Layout(
        content = {
            for (r in 0 until rowCount) {
                val isHeader = hasHeaders && r == 0
                val rowCells = if (isHeader) {
                    table.headers
                } else {
                    val bodyIndex = r - if (hasHeaders) 1 else 0
                    table.rows.getOrElse(bodyIndex) { emptyList() }
                }
                for (c in 0 until colCount) {
                    TableCellBox(
                        rawText = rowCells.getOrElse(c) { "" },
                        textColor = textColor,
                        isHeader = isHeader,
                        align = resolvedAlignments.getOrElse(c) { TableAlign.LEFT },
                        allAgents = allAgents,
                        gatewayUrl = gatewayUrl,
                        onClickBotChip = onClickBotChip,
                        findQuery = findQuery,
                        isActiveFindEntry = isActiveFindEntry,
                        activeOccurrenceIndex = activeOccurrenceIndex
                    )
                }
            }
        },
        measurePolicy = measurePolicy,
        modifier = modifier.drawWithContent {
            drawContent()
            if (!geometry.hasGeometry) return@drawWithContent
            val contentWidth = geometry.contentWidth.toFloat()
            val contentHeight = geometry.contentHeight.toFloat()
            if (contentWidth <= 0f || contentHeight <= 0f) return@drawWithContent
            val strokeWidth = dividerThickness.toPx()
            val colOffsets = geometry.colOffsets
            val rowOffsets = geometry.rowOffsets
            for (c in 1 until colOffsets.size) {
                val lineX = colOffsets[c] - dividerPx / 2f
                drawLine(
                    color = dividerColor,
                    start = Offset(lineX, 0f),
                    end = Offset(lineX, contentHeight),
                    strokeWidth = strokeWidth
                )
            }
            for (r in 1 until rowOffsets.size) {
                val lineY = rowOffsets[r] - dividerPx / 2f
                drawLine(
                    color = dividerColor,
                    start = Offset(0f, lineY),
                    end = Offset(contentWidth, lineY),
                    strokeWidth = strokeWidth
                )
            }
        }
    )
}

/**
 * Standalone TableCard rendered outside the assistant text bubble:
 * - 20.dp continuous corner radius
 * - Hairline strokeSoft rules, NO zebra striping
 * - Full SandRichInlineText inside cells + auto right-aligned numeric columns
 * - 26x4.dp bottom scroll track + minimal subtle expand trigger
 * - Horizontal nested-scroll lock preventing chat/back swipe interception
 */
@Composable
fun StandaloneTableCard(
    table: MarkdownBlock.Table,
    textColor: Color,
    allAgents: List<AgentSummary> = emptyList(),
    gatewayUrl: String? = null,
    onClickBotChip: ((AgentSummary) -> Unit)? = null,
    findQuery: String = "",
    isActiveFindEntry: Boolean = false,
    activeOccurrenceIndex: Int = 0,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val haptics = rememberRokBotHaptics()
    val scrollState = rememberScrollState()
    var showFullscreenReader by remember { mutableStateOf(false) }
    val horizontalLock = LocalTableHorizontalDragLock.current
    val colCount = maxOf(table.headers.size, table.rows.maxOfOrNull { it.size } ?: 0).coerceAtLeast(1)
    val resolvedAlignments = remember(table) {
        List(colCount) { c -> resolveTableColumnAlignment(table, c) }
    }

    val horizontalScrollSink = remember {
        object : NestedScrollConnection {
            override fun onPostScroll(
                consumed: Offset,
                available: Offset,
                source: NestedScrollSource
            ): Offset = Offset(x = available.x, y = 0f)

            override suspend fun onPostFling(consumed: Velocity, available: Velocity): Velocity {
                return Velocity(x = available.x, y = 0f)
            }
        }
    }

    DisposableEffect(Unit) {
        onDispose { horizontalLock?.value = false }
    }

    Surface(
        shape = RoundedCornerShape(20.dp),
        color = colors.bgPaper,
        border = BorderStroke(0.6.dp, sand.strokeSoft),
        modifier = modifier
            .fillMaxWidth()
            .pointerInput(Unit) {
                val slop = viewConfiguration.touchSlop
                awaitPointerEventScope {
                    while (true) {
                        val down = awaitPointerEvent(PointerEventPass.Initial)
                        val primary = down.changes.firstOrNull { it.pressed } ?: continue
                        val start = primary.position
                        var lockedHere = false
                        try {
                            while (true) {
                                val ev = awaitPointerEvent(PointerEventPass.Initial)
                                val ch = ev.changes.firstOrNull { it.id == primary.id }
                                if (ch == null || !ch.pressed) {
                                    break
                                }
                                val dx = abs(ch.position.x - start.x)
                                val dy = abs(ch.position.y - start.y)
                                if (!lockedHere && dx > slop * 0.5f && dx >= dy) {
                                    lockedHere = true
                                    horizontalLock?.value = true
                                }
                            }
                        } finally {
                            if (lockedHere) horizontalLock?.value = false
                        }
                    }
                }
            }
            .nestedScroll(horizontalScrollSink)
    ) {
        val context = LocalContext.current
        val isZh = LocalIsChinese.current
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .background(sand.bgCard)
        ) {
            // Dedicated top utility bar above the header row (matching Web & iOS) so Copy CSV never overlaps columns
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 8.dp, vertical = 6.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp, Alignment.End)
            ) {
                Surface(
                    onClick = {
                        haptics.tick()
                        copyToClipboard(context, formatTableAsCsv(table))
                        Toast.makeText(context, if (isZh) "已复制 CSV" else "Copied CSV", Toast.LENGTH_SHORT).show()
                    },
                    shape = CircleShape,
                    color = sand.bgCardOpaque,
                    border = BorderStroke(0.5.dp, sand.strokeSoft),
                    modifier = Modifier.height(26.dp)
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(3.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.ContentCopy,
                            contentDescription = tr("复制表格 CSV", "Copy CSV"),
                            tint = sand.textTertiary,
                            modifier = Modifier.size(11.dp)
                        )
                        Text(
                            text = tr("复制 CSV", "Copy CSV"),
                            color = sand.textTertiary,
                            fontSize = 10.5.sp,
                            fontWeight = FontWeight.Medium
                        )
                    }
                }
                Surface(
                    onClick = {
                        haptics.tick()
                        showFullscreenReader = true
                    },
                    shape = CircleShape,
                    color = sand.bgCardOpaque,
                    border = BorderStroke(0.5.dp, sand.strokeSoft),
                    modifier = Modifier.size(26.dp)
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            imageVector = Icons.Rounded.OpenInFull,
                            contentDescription = tr("全屏表格", "Expand table"),
                            tint = sand.textTertiary,
                            modifier = Modifier.size(13.dp)
                        )
                    }
                }
            }
            HorizontalDivider(thickness = 0.6.dp, color = sand.strokeSoft)

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(scrollState)
            ) {
                MarkdownTableGrid(
                    table = table,
                    resolvedAlignments = resolvedAlignments,
                    textColor = textColor,
                    dividerColor = sand.strokeSoft,
                    minTotalWidthPx = 0,
                    allAgents = allAgents,
                    gatewayUrl = gatewayUrl,
                    onClickBotChip = onClickBotChip,
                    findQuery = findQuery,
                    isActiveFindEntry = isActiveFindEntry,
                    activeOccurrenceIndex = activeOccurrenceIndex
                )
            }

            val showTableScrollTrack by remember(scrollState) {
                derivedStateOf { scrollState.maxValue > 0 }
            }
            if (showTableScrollTrack) {
                val trackWidthRef = remember { intArrayOf(0) }
                val thumbW = 26.dp
                val thumbWidthPx = with(LocalDensity.current) { thumbW.toPx() }
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 12.dp, vertical = 6.dp)
                        .height(4.dp)
                        .onSizeChanged { trackWidthRef[0] = it.width }
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .clip(RoundedCornerShape(2.dp))
                            .background(sand.strokeSoft.copy(alpha = 0.5f))
                    )
                    Box(
                        modifier = Modifier
                            .offset {
                                val maxVal = scrollState.maxValue
                                val frac = if (maxVal > 0) (scrollState.value.toFloat() / maxVal.toFloat()).coerceIn(0f, 1f) else 0f
                                val travelPx = (trackWidthRef[0] - thumbWidthPx).coerceAtLeast(0f)
                                IntOffset((travelPx * frac).roundToInt(), 0)
                            }
                            .width(thumbW)
                            .height(4.dp)
                            .clip(RoundedCornerShape(2.dp))
                            .background(sand.textTertiary)
                    )
                }
            }
        }
    }

    if (showFullscreenReader) {
        FullscreenTableReaderDialog(
            table = table,
            textColor = textColor,
            allAgents = allAgents,
            gatewayUrl = gatewayUrl,
            onClickBotChip = onClickBotChip,
            onDismiss = { showFullscreenReader = false }
        )
    }
}

@Composable
private fun FullscreenTableReaderDialog(
    table: MarkdownBlock.Table,
    textColor: Color,
    allAgents: List<AgentSummary> = emptyList(),
    gatewayUrl: String? = null,
    onClickBotChip: ((AgentSummary) -> Unit)? = null,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val context = LocalContext.current
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val hScroll = rememberScrollState()
    val vScroll = rememberScrollState()
    var readerViewportWidthPx by remember { mutableIntStateOf(0) }
    val colCount = maxOf(table.headers.size, table.rows.maxOfOrNull { it.size } ?: 0).coerceAtLeast(1)
    val resolvedAlignments = remember(table) {
        List(colCount) { c -> resolveTableColumnAlignment(table, c) }
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)
    ) {
        BackHandler { onDismiss() }
        Surface(
            modifier = Modifier.fillMaxSize(),
            color = colors.bgPaper
        ) {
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
                        text = tr("表格视图", "Table Reader"),
                        color = colors.textPrimary,
                        fontSize = 17.sp,
                        fontWeight = FontWeight.SemiBold,
                        modifier = Modifier.weight(1f)
                    )
                    TextButton(onClick = {
                        haptics.tick()
                        copyToClipboard(context, formatTableAsCsv(table))
                        Toast.makeText(context, if (isZh) "已复制 CSV" else "Copied CSV", Toast.LENGTH_SHORT).show()
                    }) {
                        Icon(Icons.Rounded.ContentCopy, contentDescription = null, modifier = Modifier.size(16.dp), tint = colors.blueAccent)
                        Spacer(Modifier.width(4.dp))
                        Text(tr("复制 CSV", "Copy CSV"), color = colors.blueAccent)
                    }
                }
                HorizontalDivider(thickness = 0.6.dp, color = sand.strokeSoft)
                val contentPadding = 14.dp
                val horizontalPaddingPx = with(LocalDensity.current) { contentPadding.roundToPx() * 2 }
                Box(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxWidth()
                        .onSizeChanged { readerViewportWidthPx = it.width }
                ) {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .verticalScroll(vScroll)
                            .horizontalScroll(hScroll)
                            .padding(contentPadding)
                            .wrapContentHeight(Alignment.Top)
                    ) {
                        SelectionContainer {
                            Box(
                                modifier = Modifier
                                    .clip(RoundedCornerShape(20.dp))
                                    .background(sand.bgCard),
                                propagateMinConstraints = true
                            ) {
                                MarkdownTableGrid(
                                    table = table,
                                    resolvedAlignments = resolvedAlignments,
                                    textColor = textColor,
                                    dividerColor = sand.strokeSoft,
                                    maxColWidth = 280.dp,
                                    minTotalWidthPx = (readerViewportWidthPx - horizontalPaddingPx).coerceAtLeast(0),
                                    allAgents = allAgents,
                                    gatewayUrl = gatewayUrl,
                                    onClickBotChip = onClickBotChip
                                )
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun TableCellBox(
    rawText: String,
    textColor: Color,
    isHeader: Boolean,
    align: TableAlign,
    allAgents: List<AgentSummary> = emptyList(),
    gatewayUrl: String? = null,
    onClickBotChip: ((AgentSummary) -> Unit)? = null,
    findQuery: String = "",
    isActiveFindEntry: Boolean = false,
    activeOccurrenceIndex: Int = 0
) {
    val textAlign = when (align) {
        TableAlign.CENTER -> TextAlign.Center
        TableAlign.RIGHT -> TextAlign.End
        TableAlign.LEFT -> TextAlign.Start
    }
    val boxAlign = when (align) {
        TableAlign.CENTER -> Alignment.Center
        TableAlign.RIGHT -> Alignment.CenterEnd
        TableAlign.LEFT -> Alignment.CenterStart
    }
    Box(
        modifier = Modifier
            .padding(horizontal = 12.dp, vertical = 9.dp),
        contentAlignment = boxAlign
    ) {
        SandRichInlineText(
            raw = rawText,
            style = SandChatType.body(textColor).copy(
                fontSize = 14.sp,
                fontWeight = if (isHeader) FontWeight.SemiBold else FontWeight.Normal,
                textAlign = textAlign,
                lineHeight = 20.sp,
                fontFeatureSettings = "tnum"
            ),
            textColor = textColor,
            allAgents = allAgents,
            gatewayUrl = gatewayUrl,
            findQuery = findQuery,
            isActiveFindEntry = isActiveFindEntry,
            activeOccurrenceIndex = activeOccurrenceIndex,
            onClickBotChip = onClickBotChip,
            includeFavicons = true
        )
    }
}

/** Clean Blockquote: 2.dp rounded textTertiary vertical bar supporting nested BlockList/blocks. */
@Composable
private fun BlockquoteCard(
    lines: List<String>,
    textColor: Color,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    findQuery: String,
    isActiveFindEntry: Boolean,
    activeOccurrenceIndex: Int,
    onClickBotChip: ((AgentSummary) -> Unit)?
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val callout = remember(lines) { dev.rokbot.app.ui.chat.cards.parseMarkdownCallout(lines) }
    if (callout != null) {
        val toneKey = callout.kind.name.lowercase(java.util.Locale.US)
        val accent = dev.rokbot.app.ui.chat.cards.cardToneColor(toneKey)
        val icon = dev.rokbot.app.ui.chat.cards.cardToneIcon(toneKey)
        val bodyJoined = remember(callout.bodyLines) { callout.bodyLines.joinToString("\n") }
        val innerBlocks = remember(bodyJoined) { RokBotMarkdownParser.parseBlocks(bodyJoined) }
        Surface(
            shape = RoundedCornerShape(12.dp),
            color = accent.copy(alpha = if (colors.isDark) 0.14f else 0.08f),
            border = BorderStroke(0.75.dp, accent.copy(alpha = 0.28f)),
            modifier = Modifier
                .fillMaxWidth()
                .padding(vertical = 3.dp)
        ) {
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .drawBehind {
                        val barW = 3.dp.toPx()
                        drawRoundRect(
                            color = accent,
                            topLeft = Offset.Zero,
                            size = Size(barW, size.height),
                            cornerRadius = CornerRadius(barW, barW)
                        )
                    }
                    .padding(start = 13.dp, end = 12.dp, top = 9.dp, bottom = 9.dp)
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp)
                    ) {
                        Icon(icon, contentDescription = null, tint = accent, modifier = Modifier.size(14.dp))
                        Text(
                            text = tr(callout.kind.labelZh, callout.kind.labelEn),
                            color = accent,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold
                        )
                    }
                    if (innerBlocks.isNotEmpty()) {
                        RokBotMarkdownBlocks(
                            blocks = innerBlocks,
                            textColor = textColor,
                            isStreaming = false,
                            allAgents = allAgents,
                            gatewayUrl = gatewayUrl,
                            onClickBotChip = onClickBotChip,
                            modifier = Modifier.fillMaxWidth()
                        )
                    }
                }
            }
        }
        return
    }
    val joined = remember(lines) { lines.joinToString("\n") }
    val innerBlocks = remember(joined) { RokBotMarkdownParser.parseBlocks(joined) }
    val quoteInk = textColor.copy(alpha = 0.86f)
    val barColor = sand.textTertiary
    Box(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 2.dp)
            .drawBehind {
                val barW = 2.dp.toPx()
                drawRoundRect(
                    color = barColor,
                    topLeft = Offset.Zero,
                    size = Size(barW, size.height),
                    cornerRadius = CornerRadius(barW, barW)
                )
            }
            .padding(start = 12.dp)
    ) {
        RokBotMarkdownBlocks(
            blocks = innerBlocks,
            textColor = quoteInk,
            isStreaming = false,
            allAgents = allAgents,
            gatewayUrl = gatewayUrl,
            onClickBotChip = onClickBotChip,
            modifier = Modifier.fillMaxWidth()
        )
    }
}

@Composable
private fun TaskListCard(
    items: List<TaskItem>,
    textColor: Color,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    findQuery: String,
    isActiveFindEntry: Boolean,
    activeOccurrenceIndex: Int,
    onClickBotChip: ((AgentSummary) -> Unit)?
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(6.dp)
    ) {
        items.forEach { task ->
            val ink = if (task.checked) textColor.copy(alpha = 0.65f) else textColor
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = (task.indentLevel * 14).dp),
                verticalAlignment = Alignment.Top,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                Surface(
                    shape = RoundedCornerShape(4.5.dp),
                    color = if (task.checked) sand.blueAccent else Color.Transparent,
                    border = BorderStroke(1.2.dp, if (task.checked) sand.blueAccent else colors.textMuted.copy(alpha = 0.6f)),
                    modifier = Modifier
                        .padding(top = 4.dp)
                        .size(16.dp)
                ) {
                    if (task.checked) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(
                                imageVector = Icons.Rounded.Check,
                                contentDescription = null,
                                tint = Color.White,
                                modifier = Modifier.size(11.dp)
                            )
                        }
                    }
                }
                SandRichInlineText(
                    raw = task.text,
                    style = SandChatType.body(ink).copy(
                        textDecoration = if (task.checked) TextDecoration.LineThrough else TextDecoration.None
                    ),
                    textColor = ink,
                    allAgents = allAgents,
                    gatewayUrl = gatewayUrl,
                    findQuery = findQuery,
                    isActiveFindEntry = isActiveFindEntry,
                    activeOccurrenceIndex = activeOccurrenceIndex,
                    onClickBotChip = onClickBotChip,
                    modifier = Modifier.weight(1f)
                )
            }
        }
    }
}

@SuppressLint("SetJavaScriptEnabled")
@Composable
private fun DisplayMathCard(
    expression: String,
    textColor: Color
) {
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val scrollState = rememberScrollState()
    val mathHtml = remember(expression, textColor, colors.isDark) {
        val argb = textColor.toArgb()
        val hexColor = String.format("#%06X", 0xFFFFFF and argb)
        buildDisplayMathHtml(expression, hexColor, colors.isDark)
    }

    Box(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(8.dp))
            .background(sand.quaternaryFill)
            .holdBackSwipeWhileDragging()
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(scrollState)
                .padding(horizontal = 14.dp, vertical = 10.dp),
            contentAlignment = Alignment.Center
        ) {
            val mathWebReady = rememberScrollSettledWebViewReady(mathHtml, settleMs = 140L)
            if (mathWebReady) {
                AndroidView(
                    factory = { ctx ->
                        createSandboxedSvgWebView(ctx).apply {
                            isHorizontalScrollBarEnabled = false
                            isVerticalScrollBarEnabled = false
                            loadDataWithBaseURL("about:blank", mathHtml, "text/html", "UTF-8", null)
                        }
                    },
                    update = { wv ->
                        val key = "${colors.isDark}:${expression.hashCode()}"
                        if (wv.tag != key) {
                            wv.tag = key
                            wv.loadDataWithBaseURL("about:blank", mathHtml, "text/html", "UTF-8", null)
                        }
                    },
                    onRelease = { wv ->
                        wv.stopLoading()
                        wv.destroy()
                    },
                    modifier = Modifier
                        .widthIn(min = 120.dp)
                        .wrapContentWidth()
                        .heightIn(min = 38.dp, max = 140.dp)
                )
            } else {
                Text(
                    text = remember(expression) { prettifyMathExpression(expression) },
                    color = textColor,
                    fontSize = 15.5.sp,
                    fontStyle = FontStyle.Italic,
                    modifier = Modifier.heightIn(min = 38.dp)
                )
            }
        }
        val fadeRampPx = with(LocalDensity.current) { 16.dp.toPx() }.coerceAtLeast(1f)
        val leadingBrush = remember(sand.quaternaryFill) {
            Brush.horizontalGradient(listOf(sand.quaternaryFill, Color.Transparent))
        }
        val trailingBrush = remember(sand.quaternaryFill) {
            Brush.horizontalGradient(listOf(Color.Transparent, sand.quaternaryFill))
        }
        Box(
            modifier = Modifier
                .align(Alignment.CenterStart)
                .width(20.dp)
                .matchParentSize()
                .graphicsLayer {
                    alpha = (scrollState.value.toFloat() / fadeRampPx).coerceIn(0f, 1f)
                }
                .background(leadingBrush)
        )
        Box(
            modifier = Modifier
                .align(Alignment.CenterEnd)
                .width(20.dp)
                .matchParentSize()
                .graphicsLayer {
                    alpha = ((scrollState.maxValue - scrollState.value).toFloat() / fadeRampPx).coerceIn(0f, 1f)
                }
                .background(trailingBrush)
        )
    }
}

private val MATH_REPLACEMENTS = listOf(
    "\\alpha" to "α", "\\beta" to "β", "\\gamma" to "γ", "\\delta" to "δ",
    "\\epsilon" to "ε", "\\varepsilon" to "ε", "\\zeta" to "ζ", "\\eta" to "η",
    "\\theta" to "θ", "\\vartheta" to "ϑ", "\\iota" to "ι", "\\kappa" to "κ",
    "\\lambda" to "λ", "\\mu" to "μ", "\\nu" to "ν", "\\xi" to "ξ",
    "\\pi" to "π", "\\rho" to "ρ", "\\sigma" to "σ", "\\tau" to "τ",
    "\\upsilon" to "υ", "\\phi" to "φ", "\\varphi" to "ϕ", "\\chi" to "χ",
    "\\psi" to "ψ", "\\omega" to "ω",
    "\\Gamma" to "Γ", "\\Sigma" to "Σ", "\\Delta" to "Δ", "\\Theta" to "Θ",
    "\\Lambda" to "Λ", "\\Xi" to "Ξ", "\\Pi" to "Π", "\\Phi" to "Φ",
    "\\Psi" to "Ψ", "\\Omega" to "Ω",
    "\\sum" to "∑", "\\prod" to "∏", "\\coprod" to "∐", "\\int" to "∫",
    "\\iint" to "∬", "\\oint" to "∮", "\\sqrt" to "√", "\\infty" to "∞",
    "\\partial" to "∂", "\\nabla" to "∇", "\\forall" to "∀", "\\exists" to "∃",
    "\\emptyset" to "∅", "\\varnothing" to "∅",
    "\\leq" to "≤", "\\le" to "≤", "\\geq" to "≥", "\\ge" to "≥",
    "\\neq" to "≠", "\\ne" to "≠", "\\approx" to "≈", "\\sim" to "∼",
    "\\simeq" to "≃", "\\cong" to "≅", "\\equiv" to "≡", "\\propto" to "∝",
    "\\times" to "×", "\\cdot" to "·", "\\div" to "÷", "\\pm" to "±", "\\mp" to "∓",
    "\\to" to "→", "\\rightarrow" to "→", "\\leftarrow" to "←", "\\leftrightarrow" to "↔",
    "\\Rightarrow" to "⇒", "\\Leftarrow" to "⇐", "\\Leftrightarrow" to "⇔", "\\mapsto" to "↦",
    "\\in" to "∈", "\\notin" to "∉", "\\ni" to "∋", "\\subset" to "⊂",
    "\\subseteq" to "⊆", "\\supset" to "⊃", "\\supseteq" to "⊇",
    "\\cup" to "∪", "\\cap" to "∩", "\\setminus" to "∖",
    "\\land" to "∧", "\\lor" to "∨", "\\neg" to "¬", "\\dots" to "…", "\\ldots" to "…", "\\cdots" to "⋯",
    "\\mathbb{R}" to "ℝ", "\\mathbb{N}" to "ℕ", "\\mathbb{Z}" to "ℤ", "\\mathbb{C}" to "ℂ", "\\mathbb{Q}" to "ℚ"
)

private val LATEX_FRAC_REGEX = Regex("""\\(?:d|t)?frac\{([^{}]+)\}\{([^{}]+)\}""")

internal fun prettifyMathExpression(raw: String): String {
    var out = raw.trim()
    out = out.replace(LATEX_FRAC_REGEX) { m ->
        "(${m.groupValues[1]})/(${m.groupValues[2]})"
    }
    for ((latex, unicode) in MATH_REPLACEMENTS) {
        out = out.replace(latex, unicode)
    }
    return out
}

private fun escapeHtmlString(s: String): String = s
    .replace("&", "&amp;")
    .replace("<", "&lt;")
    .replace(">", "&gt;")
    .replace("\"", "&quot;")

/**
 * Self-contained offline LaTeX -> native MathML HTML document for sandboxed WebView rendering.
 * Handles fractions, roots, stacked limits, subscripts/superscripts, matrices/cases, accents, and 80+ symbols.
 */
internal fun buildDisplayMathHtml(expression: String, hexColor: String, isDark: Boolean): String {
    val escapedTex = expression
        .replace("\\", "\\\\")
        .replace("\"", "\\\"")
        .replace("\n", "\\n")
        .replace("</", "<\\/")
    val fallbackText = escapeHtmlString(prettifyMathExpression(expression))
    return """
        <!DOCTYPE html>
        <html>
        <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline';">
        <style>
          html, body {
            margin: 0; padding: 0; background: transparent; color: $hexColor;
            font-family: 'Times New Roman', Georgia, serif; font-size: 16px; line-height: 1.45;
            display: flex; align-items: center; justify-content: center; min-height: 36px;
          }
          #out { padding: 2px 4px; white-space: nowrap; }
          math { font-size: 1.08em; }
        </style>
        </head>
        <body>
        <div id="out">$fallbackText</div>
        <script>
        (function(){
          var tex = "$escapedTex";
          var SYM = {
            alpha:'α',beta:'β',gamma:'γ',delta:'δ',epsilon:'ε',varepsilon:'ε',zeta:'ζ',eta:'η',
            theta:'θ',vartheta:'ϑ',iota:'ι',kappa:'κ',lambda:'λ',mu:'μ',nu:'ν',xi:'ξ',
            pi:'π',rho:'ρ',sigma:'σ',tau:'τ',upsilon:'υ',phi:'φ',varphi:'ϕ',chi:'χ',psi:'ψ',omega:'ω',
            Gamma:'Γ',Delta:'Δ',Theta:'Θ',Lambda:'Λ',Xi:'Ξ',Pi:'Π',Sigma:'Σ',Upsilon:'Υ',Phi:'Φ',Psi:'Ψ',Omega:'Ω',
            infty:'∞',partial:'∂',nabla:'∇',forall:'∀',exists:'∃',emptyset:'∅',varnothing:'∅',
            leq:'≤',le:'≤',geq:'≥',ge:'≥',neq:'≠',ne:'≠',approx:'≈',sim:'∼',simeq:'≃',cong:'≅',equiv:'≡',propto:'∝',
            times:'×',cdot:'·',div:'÷',pm:'±',mp:'∓',to:'→',rightarrow:'→',leftarrow:'←',leftrightarrow:'↔',
            Rightarrow:'⇒',Leftarrow:'⇐',Leftrightarrow:'⇔',mapsto:'↦',
            'in':'∈',notin:'∉',ni:'∋',subset:'⊂',subseteq:'⊆',supset:'⊃',supseteq:'⊇',
            cup:'∪',cap:'∩',setminus:'∖',land:'∧',lor:'∨',neg:'¬',dots:'…',ldots:'…',cdots:'⋯',vdots:'⋮',ddots:'⋱',
            sum:'∑',prod:'∏',coprod:'∐','int':'∫',iint:'∬',oint:'∮',lim:'lim',sin:'sin',cos:'cos',tan:'tan',log:'log',ln:'ln',exp:'exp',max:'max',min:'min',sup:'sup',inf:'inf',arg:'arg',det:'det'
          };
          var BIG = {sum:1,prod:1,coprod:1,'int':1,iint:1,oint:1,lim:1,max:1,min:1,sup:1,inf:1};
          var BB = {R:'ℝ',N:'ℕ',Z:'ℤ',C:'ℂ',Q:'ℚ',P:'ℙ',E:'𝔼'};
          function esc(s){return s.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');}
          var i = 0, n = tex.length;
          function skipWs(){while(i<n && /\s/.test(tex[i]))i++;}
          function readGroup(){
            skipWs();
            if(i>=n) return '';
            if(tex[i]==='{'){
              i++; var d=1, start=i;
              while(i<n && d>0){ if(tex[i]==='{'&&tex[i-1]!=='\\')d++; else if(tex[i]==='}'&&tex[i-1]!=='\\')d--; i++; }
              return tex.slice(start, d===0?i-1:i);
            }
            if(tex[i]==='\\'){
              var s=i; i++;
              if(i<n && /[A-Za-z]/.test(tex[i])){while(i<n && /[A-Za-z]/.test(tex[i]))i++;} else if(i<n){i++;}
              return tex.slice(s,i);
            }
            return tex[i++];
          }
          function parseExpr(stop){
            var nodes = [];
            while(i<n){
              skipWs();
              if(i>=n) break;
              if(stop && tex.slice(i, i+stop.length)===stop) break;
              var node = parseAtom();
              if(node !== null) nodes.push(node);
            }
            return nodes.length===1 ? nodes[0] : '<mrow>' + nodes.join('') + '</mrow>';
          }
          function parseSubExpr(s){
            var savedTex = tex, savedI = i, savedN = n;
            tex = s; i = 0; n = s.length;
            var res = parseExpr(null);
            tex = savedTex; i = savedI; n = savedN;
            return res;
          }
          function parseAtom(){
            skipWs();
            if(i>=n) return null;
            var base = '';
            var isBig = false;
            var ch = tex[i];
            if(ch==='{'){
              base = parseSubExpr(readGroup());
            } else if(ch==='\\'){
              i++;
              var cmd = '';
              if(i<n && /[A-Za-z]/.test(tex[i])){ while(i<n && /[A-Za-z]/.test(tex[i])) cmd += tex[i++]; }
              else if(i<n){ cmd = tex[i++]; }
              if(cmd==='frac' || cmd==='dfrac' || cmd==='tfrac'){
                var num = parseSubExpr(readGroup()), den = parseSubExpr(readGroup());
                base = '<mfrac>' + num + den + '</mfrac>';
              } else if(cmd==='sqrt'){
                skipWs();
                if(tex[i]==='['){
                  i++; var deg=''; while(i<n && tex[i]!==']') deg+=tex[i++]; if(tex[i]===']')i++;
                  base = '<mroot>' + parseSubExpr(readGroup()) + parseSubExpr(deg) + '</mroot>';
                } else {
                  base = '<msqrt>' + parseSubExpr(readGroup()) + '</msqrt>';
                }
              } else if(cmd==='text' || cmd==='mathrm' || cmd==='textbf'){
                base = '<mtext>' + esc(readGroup()) + '</mtext>';
              } else if(cmd==='mathbb'){
                var g = readGroup().trim();
                base = '<mi>' + esc(BB[g] || g) + '</mi>';
              } else if(cmd==='hat' || cmd==='bar' || cmd==='overline' || cmd==='vec' || cmd==='tilde' || cmd==='dot'){
                var ov = cmd==='hat'?'^':cmd==='vec'?'→':cmd==='tilde'?'~':cmd==='dot'?'˙':'¯';
                base = '<mover accent="true">' + parseSubExpr(readGroup()) + '<mo>' + ov + '</mo></mover>';
              } else if(cmd==='underline'){
                base = '<munder accentunder="true">' + parseSubExpr(readGroup()) + '<mo>_</mo></munder>';
              } else if(cmd==='left' || cmd==='right'){
                skipWs();
                var d = tex[i] || ''; if(d==='\\'){i++; d = tex[i]||'';} if(i<n) i++;
                if(d==='.') d='';
                base = d ? '<mo stretchy="true">' + esc(d==='{'||d==='}'?d:d) + '</mo>' : '<mrow/>';
              } else if(cmd==='begin'){
                var env = readGroup().trim();
                var endTok = '\\end{' + env + '}';
                var endIdx = tex.indexOf(endTok, i);
                var body = endIdx>=0 ? tex.slice(i, endIdx) : tex.slice(i);
                i = endIdx>=0 ? endIdx + endTok.length : n;
                var rowStrs = body.split('\\\\');
                var mrows = rowStrs.map(function(r){
                  var cells = r.split('&').map(function(c){ return '<mtd>' + parseSubExpr(c) + '</mtd>'; }).join('');
                  return '<mtr>' + cells + '</mtr>';
                }).join('');
                var tbl = '<mtable>' + mrows + '</mtable>';
                if(env==='pmatrix') base = '<mrow><mo>(</mo>' + tbl + '<mo>)</mo></mrow>';
                else if(env==='bmatrix') base = '<mrow><mo>[</mo>' + tbl + '<mo>]</mo></mrow>';
                else if(env==='vmatrix') base = '<mrow><mo>|</mo>' + tbl + '<mo>|</mo></mrow>';
                else if(env==='cases') base = '<mrow><mo>{</mo>' + tbl + '</mrow>';
                else base = tbl;
              } else if(cmd==='\\' || cmd==='quad' || cmd==='qquad' || cmd===',' || cmd===';' || cmd===':'){
                base = '<mspace width="0.4em"/>';
              } else if(SYM[cmd]){
                isBig = !!BIG[cmd];
                base = (cmd==='lim'||cmd==='sin'||cmd==='cos'||cmd==='tan'||cmd==='log'||cmd==='ln'||cmd==='exp'||cmd==='max'||cmd==='min'||cmd==='sup'||cmd==='inf'||cmd==='arg'||cmd==='det')
                  ? '<mi mathvariant="normal">' + SYM[cmd] + '</mi>'
                  : '<mo>' + SYM[cmd] + '</mo>';
              } else {
                base = '<mi>' + esc(cmd) + '</mi>';
              }
            } else if(/[0-9]/.test(ch)){
              var numStr=''; while(i<n && /[0-9.]/.test(tex[i])) numStr+=tex[i++];
              base = '<mn>' + numStr + '</mn>';
            } else if(/[A-Za-z]/.test(ch)){
              base = '<mi>' + esc(tex[i++]) + '</mi>';
            } else {
              base = '<mo>' + esc(tex[i++]) + '</mo>';
            }

            var sub = null, sup = null;
            while(true){
              skipWs();
              if(i<n && tex[i]==='_' && sub===null){ i++; sub = parseSubExpr(readGroup()); }
              else if(i<n && tex[i]==='^' && sup===null){ i++; sup = parseSubExpr(readGroup()); }
              else break;
            }
            if(sub!==null && sup!==null){
              return isBig ? '<munderover>' + base + sub + sup + '</munderover>' : '<msubsup>' + base + sub + sup + '</msubsup>';
            } else if(sub!==null){
              return isBig ? '<munder>' + base + sub + '</munder>' : '<msub>' + base + sub + '</msub>';
            } else if(sup!==null){
              return isBig ? '<mover>' + base + sup + '</mover>' : '<msup>' + base + sup + '</msup>';
            }
            return base;
          }
          try {
            var mml = '<math display="block" xmlns="http://www.w3.org/1998/Math/MathML">' + parseExpr(null) + '</math>';
            document.getElementById('out').innerHTML = mml;
          } catch(e){}
        })();
        </script>
        </body>
        </html>
    """.trimIndent()
}

/**
 * Self-contained offline Mermaid -> SVG HTML renderer for flowchart/graph, sequenceDiagram, stateDiagram, and pie.
 */
internal fun buildMermaidSvgHtml(code: String, isDark: Boolean): String {
    val bg = if (isDark) "#1E1E24" else "#F6F7F9"
    val card = if (isDark) "#2C2C32" else "#FFFFFF"
    val stroke = if (isDark) "#52525B" else "#CBD5E1"
    val accent = if (isDark) "#60A5FA" else "#2563EB"
    val text = if (isDark) "#F5F5F7" else "#141414"
    val muted = if (isDark) "#A1A1AA" else "#6E6E73"
    val escapedCode = code
        .replace("\\", "\\\\")
        .replace("\"", "\\\"")
        .replace("\n", "\\n")
        .replace("</", "<\\/")
    return """
        <!DOCTYPE html>
        <html>
        <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=4,user-scalable=yes">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline';">
        <style>
          html, body { margin:0; padding:8px; background:$bg; color:$text; font-family: -apple-system, Roboto, sans-serif; }
          svg { display:block; margin:0 auto; max-width:100%; height:auto; }
          pre { margin:0; font-family: monospace; font-size:12px; color:$muted; white-space:pre-wrap; }
        </style>
        </head>
        <body>
        <div id="root"></div>
        <script>
        (function(){
          var src = "$escapedCode".trim();
          var lines = src.split(/\r?\n/).map(function(l){return l.trim();}).filter(function(l){return l && !l.startsWith('%%');});
          var first = (lines[0]||'').toLowerCase();
          function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');}
          function svgEl(w,h,inner){
            return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 '+w+' '+h+'" width="'+w+'" height="'+h+'">' +
              '<defs><marker id="arr" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="$accent"/></marker></defs>' +
              inner + '</svg>';
          }
          if(first.startsWith('sequencediagram')){
            var actors = [], actorMap = {}, msgs = [];
            function addA(id, label){ if(!actorMap[id]){ actorMap[id] = {id:id, label:label||id, idx:actors.length}; actors.push(actorMap[id]); } }
            for(var k=1;k<lines.length;k++){
              var ln = lines[k];
              var pm = ln.match(/^(?:participant|actor)\s+(\S+)(?:\s+as\s+(.+))?$/i);
              if(pm){ addA(pm[1], pm[2]||pm[1]); continue; }
              var mm = ln.match(/^(\S+?)\s*(->>|-->>|->|-->)\s*(\S+?)\s*:\s*(.*)$/);
              if(mm){ addA(mm[1],mm[1]); addA(mm[3],mm[3]); msgs.push({from:mm[1],op:mm[2],to:mm[3],txt:mm[4]}); }
            }
            if(actors.length){
              var colW = 140, padX = 24, boxW = 104, boxH = 34, topY = 16, rowH = 44;
              var W = Math.max(280, padX*2 + actors.length*colW - (colW-boxW));
              var H = topY + boxH + 24 + msgs.length*rowH + 24;
              var out = '';
              actors.forEach(function(a,idx){
                var cx = padX + idx*colW + boxW/2;
                out += '<line x1="'+cx+'" y1="'+(topY+boxH)+'" x2="'+cx+'" y2="'+(H-16)+'" stroke="$stroke" stroke-dasharray="4 4" stroke-width="1.4"/>';
                out += '<rect x="'+(cx-boxW/2)+'" y="'+topY+'" width="'+boxW+'" height="'+boxH+'" rx="8" fill="$card" stroke="$stroke" stroke-width="1.3"/>';
                out += '<text x="'+cx+'" y="'+(topY+21)+'" text-anchor="middle" fill="$text" font-size="12" font-weight="600">'+esc(a.label.slice(0,14))+'</text>';
              });
              msgs.forEach(function(m,idx){
                var y = topY + boxH + 34 + idx*rowH;
                var x1 = padX + actorMap[m.from].idx*colW + boxW/2;
                var x2 = padX + actorMap[m.to].idx*colW + boxW/2;
                var dash = m.op.indexOf('--')===0 ? ' stroke-dasharray="5 3"' : '';
                if(x1===x2){
                  out += '<path d="M '+x1+' '+y+' h 34 v 18 h -34" fill="none" stroke="$accent" stroke-width="1.6" marker-end="url(#arr)"/>';
                  out += '<text x="'+(x1+38)+'" y="'+(y+13)+'" fill="$muted" font-size="11">'+esc(m.txt.slice(0,26))+'</text>';
                } else {
                  out += '<line x1="'+x1+'" y1="'+y+'" x2="'+x2+'" y2="'+y+'" stroke="$accent" stroke-width="1.6"'+dash+' marker-end="url(#arr)"/>';
                  out += '<text x="'+((x1+x2)/2)+'" y="'+(y-6)+'" text-anchor="middle" fill="$text" font-size="11">'+esc(m.txt.slice(0,30))+'</text>';
                }
              });
              document.getElementById('root').innerHTML = svgEl(W,H,out);
              return;
            }
          }
          // Flowchart / Graph / StateDiagram
          var isLR = /\b(LR|RL)\b/i.test(first);
          var nodes = {}, nodeOrder = [], edges = [];
          function parseNodeToken(tok){
            var m = tok.trim().match(/^([A-Za-z0-9_.\-]+)\s*(?:\(\((.+?)\)\)|\[\((.+?)\)\]|\{(.+?)\}|\[(.+?)\]|\((.+?)\))?$/);
            if(!m) return null;
            var id = m[1];
            var lbl = m[2]||m[3]||m[4]||m[5]||m[6]||id;
            var shape = m[2]?'circle':m[4]?'diamond':m[6]?'round':'rect';
            if(id==='[*]'){ id='__start__'; lbl='●'; shape='circle'; }
            if(!nodes[id]){ nodes[id]={id:id,label:lbl,shape:shape,lvl:0}; nodeOrder.push(id); }
            else if(lbl!==id){ nodes[id].label=lbl; nodes[id].shape=shape; }
            return id;
          }
          for(var k=1;k<lines.length;k++){
            var ln = lines[k];
            if(/^(subgraph|end|style|classDef|class|direction)\b/i.test(ln)) continue;
            var em = ln.match(/^(.+?)\s*(?:-->|-\.->|==>|---)\s*(?:\|([^|]+)\|\s*)?(.+)$/);
            if(em){
              var a = parseNodeToken(em[1]), b = parseNodeToken(em[3]);
              if(a && b){ edges.push({from:a,to:b,label:em[2]||''}); continue; }
            }
            parseNodeToken(ln);
          }
          if(nodeOrder.length){
            for(var pass=0; pass<nodeOrder.length; pass++){
              edges.forEach(function(e){ if(nodes[e.to].lvl <= nodes[e.from].lvl) nodes[e.to].lvl = nodes[e.from].lvl + 1; });
            }
            var byLvl = {};
            nodeOrder.forEach(function(id){ var l=nodes[id].lvl; (byLvl[l]=byLvl[l]||[]).push(nodes[id]); });
            var lvls = Object.keys(byLvl).map(Number).sort(function(a,b){return a-b;});
            var nW = 128, nH = 40, gapMain = 52, gapCross = 26, pad = 20;
            var maxPerLvl = Math.max.apply(null, lvls.map(function(l){return byLvl[l].length;}));
            var pos = {};
            lvls.forEach(function(l, li){
              var row = byLvl[l];
              row.forEach(function(nd, ri){
                if(isLR){
                  nd.x = pad + li*(nW+gapMain);
                  nd.y = pad + ri*(nH+gapCross) + ((maxPerLvl-row.length)*(nH+gapCross))/2;
                } else {
                  nd.x = pad + ri*(nW+gapCross) + ((maxPerLvl-row.length)*(nW+gapCross))/2;
                  nd.y = pad + li*(nH+gapMain);
                }
                pos[nd.id] = nd;
              });
            });
            var W = isLR ? pad*2 + lvls.length*(nW+gapMain) - gapMain : pad*2 + maxPerLvl*(nW+gapCross) - gapCross;
            var H = isLR ? pad*2 + maxPerLvl*(nH+gapCross) - gapCross : pad*2 + lvls.length*(nH+gapMain) - gapMain;
            var out = '';
            edges.forEach(function(e){
              var a = pos[e.from], b = pos[e.to];
              var x1 = isLR ? a.x+nW : a.x+nW/2, y1 = isLR ? a.y+nH/2 : a.y+nH;
              var x2 = isLR ? b.x : b.x+nW/2, y2 = isLR ? b.y+nH/2 : b.y;
              var mx = (x1+x2)/2, my = (y1+y2)/2;
              var path = isLR
                ? 'M '+x1+' '+y1+' C '+mx+' '+y1+', '+mx+' '+y2+', '+x2+' '+y2
                : 'M '+x1+' '+y1+' C '+x1+' '+my+', '+x2+' '+my+', '+x2+' '+y2;
              out += '<path d="'+path+'" fill="none" stroke="$accent" stroke-width="1.6" marker-end="url(#arr)"/>';
              if(e.label) out += '<text x="'+mx+'" y="'+(my-4)+'" text-anchor="middle" fill="$muted" font-size="10.5">'+esc(e.label.slice(0,18))+'</text>';
            });
            nodeOrder.forEach(function(id){
              var nd = pos[id];
              var rx = nd.shape==='round'?20:nd.shape==='circle'?20:9;
              if(nd.shape==='diamond'){
                var cx=nd.x+nW/2, cy=nd.y+nH/2;
                out += '<polygon points="'+cx+','+nd.y+' '+(nd.x+nW)+','+cy+' '+cx+','+(nd.y+nH)+' '+nd.x+','+cy+'" fill="$card" stroke="$stroke" stroke-width="1.4"/>';
              } else {
                out += '<rect x="'+nd.x+'" y="'+nd.y+'" width="'+nW+'" height="'+nH+'" rx="'+rx+'" fill="$card" stroke="$stroke" stroke-width="1.4"/>';
              }
              out += '<text x="'+(nd.x+nW/2)+'" y="'+(nd.y+nH/2+4)+'" text-anchor="middle" fill="$text" font-size="12" font-weight="500">'+esc(nd.label.slice(0,18))+'</text>';
            });
            document.getElementById('root').innerHTML = svgEl(Math.max(220,W), Math.max(120,H), out);
            return;
          }
          document.getElementById('root').innerHTML = '<pre>' + esc(src) + '</pre>';
        })();
        </script>
        </body>
        </html>
    """.trimIndent()
}

