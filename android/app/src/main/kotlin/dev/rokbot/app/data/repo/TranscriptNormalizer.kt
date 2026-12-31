package dev.rokbot.app.data.repo

import androidx.compose.runtime.Immutable
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.ApprovalSource
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.model.EntryAgentRef
import dev.rokbot.app.data.model.EntryAuthor
import dev.rokbot.app.data.model.PendingAction
import dev.rokbot.app.data.model.SidebarSection
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.model.VoiceCallRecord
import dev.rokbot.app.data.model.VoiceCallTurn
import dev.rokbot.app.data.model.boolVal
import dev.rokbot.app.data.model.intVal
import dev.rokbot.app.data.model.longVal
import dev.rokbot.app.data.model.str
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.floatOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.put

enum class HomeGroupKey {
    PENDING,
    RUNNING,
    UNREAD,
    READ
}

data class GroupedAgents(
    val pending: List<AgentSummary>,
    val running: List<AgentSummary>,
    val unread: List<AgentSummary>,
    val read: List<AgentSummary>
)

data class BotSectionGroup(
    val id: String,
    val name: String,
    val agents: List<AgentSummary>,
    val isPinned: Boolean = false,
    val isOther: Boolean = false,
    val section: SidebarSection? = null
)

data class AgentExchangeMessage(
    val id: String,
    val senderId: String,
    val senderName: String,
    val isFromPeer: Boolean,
    val content: String,
    val timestampMs: Long
)

data class ApprovalAction(
    val id: String,
    val labelZh: String,
    val labelEn: String
)

data class FormOptionSpec(
    val id: String,
    val label: String,
    val value: String,
    val description: String? = null
)

data class FormStepSpec(
    val prompt: String,
    val options: List<FormOptionSpec>,
    val multiSelect: Boolean = false,
    val allowCustom: Boolean = false,
    val helpText: String? = null
)

data class FormFieldSpec(
    val id: String,
    val label: String,
    val type: String,
    val options: List<String> = emptyList(),
    val required: Boolean = false,
    val placeholder: String? = null,
    val defaultValue: String? = null,
    val minValue: Float? = null,
    val maxValue: Float? = null,
    val stepValue: Float? = null
)

@Immutable
interface NormalizedChatItem {
    val key: String
    val entryId: String
    val seq: Long
    val timestampMs: Long
    val isDeletable: Boolean

    @Immutable
    data class MessageBubble(
        override val entryId: String,
        override val seq: Long,
        override val timestampMs: Long,
        val isUser: Boolean,
        val content: String,
        val isStreaming: Boolean,
        val author: EntryAuthor?,
        val senderName: String?,
        val attachments: List<AttachmentRef>,
        val replyTo: String?,
        val localStatus: String?,
        val localError: String?,
        val clientNonce: String?,
        override val isDeletable: Boolean = true,
        val reactions: Map<String, List<String>> = emptyMap(),
        val feedback: String? = null,
        val branched: Boolean = false,
        val replyCount: Int = 0,
        val editedAtMs: Long? = null,
        val fromAgent: EntryAgentRef? = null,
        val fromAgentName: String? = null,
        val toAgent: EntryAgentRef? = null,
        val voiceMemo: Boolean = false,
        val requestId: String? = null,
        val mergedEntryIds: List<String> = emptyList(),
        val isMediaCaptioned: Boolean = false
    ) : NormalizedChatItem {
        override val key: String get() = "msg:$entryId"
    }

    @Immutable
    data class UserAttachmentTile(
        override val entryId: String,
        override val seq: Long,
        override val timestampMs: Long,
        val filePath: String,
        val fileName: String,
        val mimeType: String?,
        val localStatus: String?,
        val localError: String?,
        val clientNonce: String?,
        override val isDeletable: Boolean = true,
        val sizeBytes: Long? = null,
        val durationMs: Long? = null,
        val width: Int? = null,
        val height: Int? = null,
        val peaks: List<Float>? = null,
        val transcript: String? = null,
        val reactions: Map<String, List<String>> = emptyMap(),
        val attachments: List<AttachmentRef> = emptyList(),
        val batchId: String? = null,
        val voiceMemo: Boolean = false
    ) : NormalizedChatItem {
        override val key: String get() = "uatt:$entryId"
    }

    @Immutable
    data class ReasoningCard(
        override val entryId: String,
        override val seq: Long,
        override val timestampMs: Long,
        val text: String,
        val isStreaming: Boolean,
        val durationMs: Long?,
        override val isDeletable: Boolean = false
    ) : NormalizedChatItem {
        override val key: String get() = "reason:$entryId"
    }

    @Immutable
    data class ToolCallItem(
        val entryId: String,
        val toolCallId: String,
        val name: String,
        val status: String,
        val inputJson: String,
        val outputJson: String?,
        val isError: Boolean
    )

    @Immutable
    data class ToolGroup(
        override val entryId: String,
        override val seq: Long,
        override val timestampMs: Long,
        val items: List<ToolCallItem>,
        override val isDeletable: Boolean = false
    ) : NormalizedChatItem {
        override val key: String get() = "tools:${items.firstOrNull()?.toolCallId ?: entryId}"
    }

    @Immutable
    data class ApprovalCard(
        override val entryId: String,
        override val seq: Long,
        override val timestampMs: Long,
        val approvalType: String,
        val status: String, // pending | approved | denied | expired
        val title: String,
        val subtitle: String?,
        val detail: String?,
        val expiresAtMs: Long?,
        val actions: List<ApprovalAction>,
        override val isDeletable: Boolean = true,
        val toolName: String? = null,
        val command: String? = null,
        val path: String? = null,
        val host: String? = null,
        val domain: String? = null,
        val url: String? = null,
        val connectorName: String? = null,
        val reason: String? = null,
        val cautionText: String? = null,
        val secretPrompt: String? = null,
        val secretFieldLabel: String? = null,
        val isCredentialRequest: Boolean = false,
        val resolvedDecision: String? = null,
        val handoffRequestId: String? = null,
        val rulePreview: String? = null,
        val requestId: String? = null,
        val source: ApprovalSource? = null
    ) : NormalizedChatItem {
        override val key: String get() = "appr:$entryId"
    }

    @Immutable
    data class FormCard(
        override val entryId: String,
        override val seq: Long,
        override val timestampMs: Long,
        val formType: String, // widget | user-form
        val prompt: String,
        val options: List<String>,
        val fields: List<FormFieldSpec>,
        val resolved: Boolean,
        val resolvedSummary: String?,
        override val isDeletable: Boolean = true,
        val title: String? = null,
        val helpText: String? = null,
        val multiSelect: Boolean = false,
        val allowCustom: Boolean = false,
        val optionItems: List<FormOptionSpec> = emptyList(),
        val steps: List<FormStepSpec> = emptyList(),
        val dismissed: Boolean = false,
        val privacyNote: String? = null
    ) : NormalizedChatItem {
        override val key: String get() = "form:$entryId"
    }

    @Immutable
    data class HandoffBanner(
        override val entryId: String,
        override val seq: Long,
        override val timestampMs: Long,
        val reason: String,
        val target: String,
        val vncUrl: String?,
        val resolved: Boolean,
        val handoffRequestId: String? = null,
        override val isDeletable: Boolean = false
    ) : NormalizedChatItem {
        override val key: String get() = "handoff:$entryId"
    }

    @Immutable
    data class SubagentRow(
        override val entryId: String,
        override val seq: Long,
        override val timestampMs: Long,
        val subagentId: String,
        val name: String,
        val status: String,
        val summary: String?,
        override val isDeletable: Boolean = false,
        val fromAgentId: String? = null,
        val toAgentId: String? = null,
        val promptText: String? = null
    ) : NormalizedChatItem {
        override val key: String get() = "subagent:$entryId"
    }

    @Immutable
    data class CompactionDivider(
        override val entryId: String,
        override val seq: Long,
        override val timestampMs: Long,
        val tokensBefore: Long?,
        val tokensAfter: Long?,
        override val isDeletable: Boolean = false
    ) : NormalizedChatItem {
        override val key: String get() = "compact:$entryId"
    }

    @Immutable
    data class TurnErrorChip(
        override val entryId: String,
        override val seq: Long,
        override val timestampMs: Long,
        val errorText: String,
        override val isDeletable: Boolean = false
    ) : NormalizedChatItem {
        override val key: String get() = "turnerr:$entryId"
    }

    @Immutable
    data class VoiceCallReceipt(
        override val entryId: String,
        override val seq: Long,
        override val timestampMs: Long,
        val callId: String,
        val durationMs: Long,
        val startedAtMs: Long,
        val endedAtMs: Long,
        val ending: String?,
        val summary: String?,
        val turns: List<VoiceCallTurn>,
        val turnCount: Int? = null,
        override val isDeletable: Boolean = false
    ) : NormalizedChatItem {
        override val key: String get() = "vcall:$entryId"
    }

    @Immutable
    data class RoutineSuggestionCard(
        override val entryId: String,
        override val seq: Long,
        override val timestampMs: Long,
        val title: String,
        val description: String? = null,
        val cron: String = "",
        val prompt: String = "",
        val accepted: Boolean = false,
        val dismissed: Boolean = false,
        override val isDeletable: Boolean = false
    ) : NormalizedChatItem {
        override val key: String get() = "rsug:$entryId"
    }

    @Immutable
    data class RichCard(
        override val entryId: String,
        override val seq: Long,
        override val timestampMs: Long,
        val cardType: String,
        val title: String? = null,
        val subtitle: String? = null,
        val summary: String? = null,
        val data: JsonObject = JsonObject(emptyMap()),
        override val isDeletable: Boolean = false
    ) : NormalizedChatItem {
        override val key: String get() = "rcard:$entryId"
    }
}

object TranscriptNormalizer {
    private val DELETABLE_KINDS = setOf("message", "send-message", "agent-message", "user-attachment")
    private val APPROVAL_TYPES = setOf(
        "auto-review-approval",
        "local-tool-permission",
        "connector-grant",
        "virtual-card-approval",
        "meeting-join-consent",
        "cookie-origin-approval",
        "publish-approval",
        "x-money-challenge",
        "credential-request"
    )
    private val OFF_CHAT_CHANNEL_PREFIXES = listOf("voice:", "meeting:", "meeting-request:")
    private val INVISIBLE_KINDS = setOf(
        "request-id",
        "status",
        "memory-extraction",
        "introduction-pending",
        "runner-event",
        "turn-started",
        "reasoning",
        "thinking"
    )

    private val THINK_TAG_LINE_FENCE_REGEX = Regex("^\\s{0,3}(`{3,}|~{3,}).*$")
    private val THINK_BLOCK_TAGS = listOf(
        "think",
        "thinking",
        "thought",
        "reasoning",
        "antthinking",
        "inner_monologue",
        "reflection",
        "scratchpad"
    )
    private val THINK_SPECIAL_DELIMITERS = listOf(
        "<|thought|>" to "<|/thought|>",
        "<|think|>" to "<|/think|>",
        "<|begin_of_thought|>" to "<|end_of_thought|>"
    )
    private const val MAX_THINK_OPEN_TAG_LEN = 64

    private fun isThinkAttrBoundary(c: Char): Boolean =
        c == ' ' || c == '\t' || c == '\r' || c == '\n'

    private fun matchThinkOpenTag(raw: String, start: Int): Pair<Int, String>? {
        val n = raw.length
        for ((open, close) in THINK_SPECIAL_DELIMITERS) {
            if (raw.regionMatches(start, open, 0, open.length, ignoreCase = true)) {
                return (start + open.length) to close
            }
        }
        if (start + 2 >= n || raw[start] != '<' || raw[start + 1] == '/') return null
        for (tag in THINK_BLOCK_TAGS) {
            val prefix = "<$tag"
            if (!raw.regionMatches(start, prefix, 0, prefix.length, ignoreCase = true)) continue
            val after = start + prefix.length
            if (after >= n) return null
            if (raw[after] == '>') {
                return (after + 1) to "</$tag>"
            }
            if (!isThinkAttrBoundary(raw[after])) continue
            val limit = minOf(n, start + MAX_THINK_OPEN_TAG_LEN)
            var p = after + 1
            while (p < limit) {
                val c = raw[p]
                if (c == '<') return null
                if (c == '>') {
                    return (p + 1) to "</$tag>"
                }
                p++
            }
            return null
        }
        return null
    }

    private fun matchThinkCloseTag(raw: String, start: Int): Int? {
        val n = raw.length
        for ((_, close) in THINK_SPECIAL_DELIMITERS) {
            if (raw.regionMatches(start, close, 0, close.length, ignoreCase = true)) {
                return start + close.length
            }
        }
        if (start + 3 >= n || raw[start] != '<' || raw[start + 1] != '/') return null
        for (tag in THINK_BLOCK_TAGS) {
            val stem = "</$tag"
            if (!raw.regionMatches(start, stem, 0, stem.length, ignoreCase = true)) continue
            var p = start + stem.length
            while (p < n && isThinkAttrBoundary(raw[p])) p++
            if (p < n && raw[p] == '>') return p + 1
        }
        return null
    }

    private fun findThinkCloseTag(raw: String, fromIndex: Int, closeTag: String): Pair<Int, Int>? {
        val isXml = !closeTag.startsWith("<|")
        if (!isXml) {
            val idx = raw.indexOf(closeTag, startIndex = fromIndex, ignoreCase = true)
            return if (idx >= 0) idx to (idx + closeTag.length) else null
        }
        val stem = closeTag.dropLast(1)
        val n = raw.length
        var searchFrom = fromIndex
        while (searchFrom < n) {
            val idx = raw.indexOf(stem, startIndex = searchFrom, ignoreCase = true)
            if (idx < 0) return null
            var p = idx + stem.length
            while (p < n && isThinkAttrBoundary(raw[p])) p++
            if (p < n && raw[p] == '>') return idx to (p + 1)
            searchFrom = idx + 1
        }
        return null
    }

    /**
     * Strips reasoning blocks (`<think>`, `<thinking>`, `<thought>`, `<reasoning>`,
     * `<antThinking>`, `<inner_monologue>`, `<reflection>`, `<scratchpad>`, optional
     * attributes, and `<|thought|>`, `<|think|>`, `<|begin_of_thought|>` delimiters),
     * including unclosed streaming blocks and prefill-opened orphan leading closing tags,
     * outside Markdown code fences and inline backtick spans.
     */
    fun stripThinkingTags(raw: String): String {
        if (raw.isEmpty() || !raw.contains('<')) return raw
        val sb = StringBuilder(raw.length)
        var i = 0
        val n = raw.length
        var inFenceChar: Char? = null
        var inFenceLen = 0
        var inlineBackticks = 0
        var atLineStart = true
        var seenClosedBlock = false

        while (i < n) {
            if (atLineStart) {
                var ws = i
                while (ws < n && (raw[ws] == ' ' || raw[ws] == '\t') && ws - i < 3) ws++
                if (ws < n && (raw[ws] == '`' || raw[ws] == '~')) {
                    val fc = raw[ws]
                    var fe = ws
                    while (fe < n && raw[fe] == fc) fe++
                    val flen = fe - ws
                    if (flen >= 3) {
                        val lineEnd = raw.indexOf('\n', fe).let { if (it < 0) n else it + 1 }
                        if (inFenceChar == null) {
                            inFenceChar = fc
                            inFenceLen = flen
                            inlineBackticks = 0
                        } else if (inFenceChar == fc && flen >= inFenceLen && raw.substring(fe, lineEnd).isBlank()) {
                            inFenceChar = null
                            inFenceLen = 0
                        }
                        sb.append(raw, i, lineEnd)
                        i = lineEnd
                        atLineStart = true
                        continue
                    }
                }
            }

            val ch = raw[i]
            if (inFenceChar != null) {
                sb.append(ch)
                atLineStart = ch == '\n' || ch == '\r'
                i++
                continue
            }

            if (ch == '`') {
                var end = i
                while (end < n && raw[end] == '`') end++
                val count = end - i
                if (inlineBackticks == 0) inlineBackticks = count
                else if (inlineBackticks == count) inlineBackticks = 0
                sb.append(raw, i, end)
                atLineStart = false
                i = end
                continue
            }

            if (inlineBackticks == 0 && ch == '<') {
                val openMatch = matchThinkOpenTag(raw, i)
                if (openMatch != null) {
                    val (contentStart, closeTag) = openMatch
                    val closeMatch = findThinkCloseTag(raw, contentStart, closeTag)
                    if (closeMatch != null) {
                        seenClosedBlock = true
                        var nextIdx = closeMatch.second
                        while (nextIdx < n && (raw[nextIdx] == ' ' || raw[nextIdx] == '\t' || raw[nextIdx] == '\r' || raw[nextIdx] == '\n')) {
                            if (sb.isNotEmpty() && sb[sb.length - 1] != '\n') break
                            nextIdx++
                        }
                        i = nextIdx
                        atLineStart = sb.isEmpty() || sb[sb.length - 1] == '\n'
                    } else {
                        // Unclosed streaming think block: strip until end of text
                        i = n
                    }
                    continue
                }
                val closeEnd = matchThinkCloseTag(raw, i)
                if (closeEnd != null) {
                    var nextIdx = closeEnd
                    if (!seenClosedBlock) {
                        // Prefill-opened thinking block: discard everything before this orphan closing tag.
                        sb.setLength(0)
                        seenClosedBlock = true
                        inFenceChar = null
                        inFenceLen = 0
                        inlineBackticks = 0
                        while (nextIdx < n && (raw[nextIdx] == ' ' || raw[nextIdx] == '\t' || raw[nextIdx] == '\r' || raw[nextIdx] == '\n')) {
                            nextIdx++
                        }
                        atLineStart = true
                    }
                    i = nextIdx
                    continue
                }
            }

            sb.append(ch)
            atLineStart = ch == '\n' || ch == '\r'
            i++
        }

        return sb.toString().trimStart('\r', '\n').trimEnd()
    }

    /** Drops empty / blank reaction buckets and de-duplicates reactor ids (stable emoji order). */
    fun normalizeReactions(raw: Map<String, List<String>>?): Map<String, List<String>> {
        if (raw.isNullOrEmpty()) return emptyMap()
        val out = LinkedHashMap<String, List<String>>()
        for ((emoji, users) in raw) {
            if (emoji.isBlank()) continue
            val clean = users.filter { it.isNotBlank() }.distinct()
            if (clean.isNotEmpty()) out[emoji] = clean
        }
        return out
    }

    /** Pure toggle helper used for optimistic reaction updates. */
    fun toggleReaction(
        current: Map<String, List<String>>?,
        emoji: String,
        userId: String
    ): Map<String, List<String>> {
        val base = LinkedHashMap(normalizeReactions(current))
        val users = base[emoji].orEmpty()
        val next = if (userId in users) users - userId else users + userId
        if (next.isEmpty()) base.remove(emoji) else base[emoji] = next
        return base
    }

    fun isDeletable(entry: TranscriptEntry): Boolean {
        if (entry.kind !in DELETABLE_KINDS) return false
        if (entry.kind == "message" && entry.role == "system") return false
        if (entry.kind == "send-message") {
            val msgType = entry.message?.get("type")?.str.orEmpty()
            if (msgType in APPROVAL_TYPES || msgType == "widget" || msgType == "user-form" ||
                msgType == "voice-call-receipt" || msgType == "voice-call" ||
                msgType == "render-card" || entry.message?.get("card") is JsonObject
            ) {
                return false
            }
        }
        return true
    }

    enum class RichPreviewSpanKind {
        TEXT,
        BOLD,
        ITALIC,
        CODE,
        STRIKE
    }

    data class RichPreviewToken(
        val kind: RichPreviewSpanKind,
        val text: String
    )

    enum class PreviewMediaKind {
        VOICE,
        VOICE_CALL,
        IMAGE,
        VIDEO,
        FILE;

        companion object {
            fun fromAttachmentKind(raw: String?): PreviewMediaKind = when (raw?.lowercase()) {
                "audio", "voice", "voice-memo", "voice_memo" -> VOICE
                "voice-call", "voice_call" -> VOICE_CALL
                "image", "photo" -> IMAGE
                "video" -> VIDEO
                else -> FILE
            }
        }
    }

    data class ParsedRichPreview(
        val mediaKind: PreviewMediaKind? = null,
        val mediaCount: Int? = null,
        val toneTags: List<String> = emptyList(),
        val body: String = ""
    )

    private const val PREVIEW_PROSODY_WORDS =
        "whisper|whispering|soft|softly|gentle|gently|happy|cheerful|excited|laugh|laughing|chuckle|chuckling|giggle|sigh|sighing|sad|angry|calm|serious|nervous|surprised|sarcastic|playful|tired|warm|warmly|pause|break|gasp|sob|yawn|hum|singing"

    private val PREVIEW_BR_REGEX = Regex("<br\\s*/?>", RegexOption.IGNORE_CASE)
    private val PREVIEW_VOICE_CALL_PREFIX_REGEX = Regex(
        "^\\[(?:voice\\s*call(?:\\s*receipt)?|语音通话)(?:\\s*[:：]\\s*([^\\]]+))?]\\s*[:：]?\\s*",
        RegexOption.IGNORE_CASE
    )
    private val PREVIEW_VOICE_PREFIX_REGEX = Regex(
        "^\\[(?:voice\\s*note|voice\\s*memo|voice|audio|语音|语音条|语音消息)](?:\\s*[×x]\\s*(\\d+))?\\s*[:：]?\\s*",
        RegexOption.IGNORE_CASE
    )
    private val PREVIEW_IMAGE_PREFIX_REGEX = Regex(
        "^\\[(?:image|photo|图片)](?:\\s*[×x]\\s*(\\d+))?\\s*[:：]?\\s*",
        RegexOption.IGNORE_CASE
    )
    private val PREVIEW_VIDEO_PREFIX_REGEX = Regex(
        "^\\[(?:video|视频)](?:\\s*[×x]\\s*(\\d+))?\\s*[:：]?\\s*",
        RegexOption.IGNORE_CASE
    )
    private val PREVIEW_FILE_PREFIX_REGEX = Regex(
        "^\\[(?:file|attachment|文件|附件)](?:\\s*[×x]\\s*(\\d+))?\\s*[:：]?\\s*",
        RegexOption.IGNORE_CASE
    )
    private val PREVIEW_LEADING_TONE_REGEX = Regex(
        "^(?:\\[([\\u4e00-\\u9fff]{1,6})](?!\\()|\\[($PREVIEW_PROSODY_WORDS)](?!\\()|\\(($PREVIEW_PROSODY_WORDS)\\))\\s*",
        RegexOption.IGNORE_CASE
    )
    private val PREVIEW_TRUNCATED_LINK_REGEX = Regex("\\[([^\\]]+)]\\([^)\\n]*$")

    private val PREVIEW_FENCED_BLOCK_REGEX = Regex("```[\\s\\S]*?```")
    private val PREVIEW_FENCE_MARKER_REGEX = Regex("```[^\\n]*\\n?|```")
    private val PREVIEW_FENCE_OPEN_REGEX = Regex("```[^\\n]*\\n?")
    private val PREVIEW_FENCE_LANG_REGEX = Regex("```[a-zA-Z0-9_-]*\\s*")
    private val PREVIEW_IMAGE_REGEX = Regex("!\\[([^\\]]*)]\\([^)]*\\)")
    private val PREVIEW_LINK_REGEX = Regex("\\[([^\\]]+)]\\([^)]*\\)")
    private val PREVIEW_BLOCK_PREFIX_REGEX = Regex("(?m)^\\s{0,3}(?:#{1,6}\\s+|>\\s?|[-*+]\\s+|\\d+[.)]\\s+)")
    private val PREVIEW_HEADING_PREFIX_REGEX = Regex("(?m)^\\s{0,3}#{1,6}\\s+")
    private val PREVIEW_QUOTE_PREFIX_REGEX = Regex("(?m)^\\s{0,3}>\\s?")
    private val PREVIEW_LIST_PREFIX_REGEX = Regex("(?m)^\\s{0,3}[-*+]\\s+")
    private val PREVIEW_INLINE_CODE_REGEX = Regex("`([^`]+)`")
    private val PREVIEW_BOLD_STAR_REGEX = Regex("\\*\\*([^*]+)\\*\\*")
    private val PREVIEW_BOLD_UNDER_REGEX = Regex("(?<![\\p{L}\\p{N}_])__(?!\\s)([^_\\n]*(?:_(?!_)[^_\\n]*)*?)(?<!\\s)__(?![\\p{L}\\p{N}_])")
    private val PREVIEW_STRIKE_REGEX = Regex("~~([^~]+)~~")
    private val PREVIEW_ITALIC_STAR_REGEX = Regex("(?<!\\w)\\*([^*\\n]+)\\*(?!\\w)")
    private val PREVIEW_ITALIC_UNDER_REGEX = Regex("(?<![\\p{L}\\p{N}_])_(?!\\s)([^_\\n]*(?:(?<=[\\p{L}\\p{N}])_(?=[\\p{L}\\p{N}])[^_\\n]*)*?)(?<!\\s)_(?![\\p{L}\\p{N}_])")
    private val PREVIEW_MULTI_SPACE_REGEX = Regex("\\s+")
    private val PREVIEW_RICH_TOKEN_REGEX = Regex("(`[^`\\n]+`|\\*\\*[^*\\n]+?\\*\\*|(?<![\\p{L}\\p{N}_])__(?!\\s)[^_\\n]*(?:_(?!_)[^_\\n]*)*?(?<!\\s)__(?![\\p{L}\\p{N}_])|~~[^~\\n]+?~~|\\*[^*\\n]+?\\*|(?<![\\p{L}\\p{N}_])_(?!\\s)[^_\\n]*(?:(?<=[\\p{L}\\p{N}])_(?=[\\p{L}\\p{N}])[^_\\n]*)*?(?<!\\s)_(?![\\p{L}\\p{N}_]))")
    private val CUA_IMAGE_PATH_REGEX = Regex("""(/[^"\s<>]+\.(?:png|jpg|jpeg|webp))""", RegexOption.IGNORE_CASE)
    private val CUA_DATA_URL_REGEX = Regex("""(data:image/[a-zA-Z0-9+.-]+;base64,[A-Za-z0-9+/=]+)""")

    private fun countOccurrences(input: String, token: String): Int {
        if (token.isEmpty()) return 0
        var count = 0
        var idx = 0
        while (true) {
            val found = input.indexOf(token, idx)
            if (found < 0) break
            count++
            idx = found + token.length
        }
        return count
    }

    private val richPreviewCache = android.util.LruCache<String, ParsedRichPreview>(256)

    /**
     * Normalizes block-level Markdown & truncated trailing markers for single-line Bot previews
     * while preserving inline formatting (`**bold**`, `*italic*`, `` `code` ``, `~~strike~~`).
     */
    fun normalizeInlineRichPreview(raw: String, alreadyStripped: Boolean = false): String {
        val noThink = if (alreadyStripped) raw else stripThinkingTags(raw)
        if (noThink.isBlank()) return ""
        val brNormalized = if (alreadyStripped) noThink else noThink.replace(PREVIEW_BR_REGEX, " ")
        var text = brNormalized
            .replace(PREVIEW_FENCED_BLOCK_REGEX) { match ->
                match.value.replace(PREVIEW_FENCE_MARKER_REGEX, " ")
            }
            .replace(PREVIEW_FENCE_OPEN_REGEX, " ")
            .replace(PREVIEW_IMAGE_REGEX, "$1")
            .replace(PREVIEW_LINK_REGEX, "$1")
            .replace(PREVIEW_TRUNCATED_LINK_REGEX, "$1")
            .replace(PREVIEW_BLOCK_PREFIX_REGEX, "")
            .replace(PREVIEW_MULTI_SPACE_REGEX, " ")
            .trim()

        fun balanceToken(input: String, marker: String): String {
            val count = countOccurrences(input, marker)
            if (count % 2 == 1) {
                return if (input.endsWith(marker)) {
                    input.dropLast(marker.length).trimEnd()
                } else {
                    input + marker
                }
            }
            return input
        }
        fun balanceDoubleUnderscore(input: String): String {
            var open = false
            var openIdx = -1
            var i = 0
            while (i < input.length) {
                if (input[i] != '_') {
                    i++
                    continue
                }
                var runEnd = i
                while (runEnd < input.length && input[runEnd] == '_') runEnd++
                if (runEnd - i == 2) {
                    val prev = input.getOrNull(i - 1)
                    val next = input.getOrNull(i + 2)
                    val prevWord = prev != null && (prev.isLetterOrDigit() || prev == '_')
                    val nextWord = next != null && (next.isLetterOrDigit() || next == '_')
                    if (!open && !prevWord && next != null && !next.isWhitespace() && next != '_') {
                        open = true
                        openIdx = i
                    } else if (open && prev != null && !prev.isWhitespace() && prev != '_' && !nextWord) {
                        open = false
                        openIdx = -1
                    }
                }
                i = runEnd
            }
            if (!open) return input
            return if (openIdx == input.length - 2) {
                input.dropLast(2).trimEnd()
            } else {
                "${input}__"
            }
        }
        text = balanceToken(text, "`")
        text = balanceToken(text, "**")
        text = balanceDoubleUnderscore(text)
        text = balanceToken(text, "~~")
        return text.trim()
    }

    /** Parses normalized inline Markdown into styled tokens for Bot list previews. */
    fun parseInlineRichTokens(raw: String, alreadyNormalized: Boolean = false): List<RichPreviewToken> {
        val clean = if (alreadyNormalized) raw else normalizeInlineRichPreview(raw)
        if (clean.isEmpty()) return emptyList()
        val out = ArrayList<RichPreviewToken>()
        var last = 0
        for (match in PREVIEW_RICH_TOKEN_REGEX.findAll(clean)) {
            if (match.range.first > last) {
                out.add(RichPreviewToken(RichPreviewSpanKind.TEXT, clean.substring(last, match.range.first)))
            }
            val token = match.value
            when {
                token.startsWith("`") && token.endsWith("`") && token.length >= 2 ->
                    out.add(RichPreviewToken(RichPreviewSpanKind.CODE, token.substring(1, token.length - 1)))
                (token.startsWith("**") && token.endsWith("**")) ||
                    (token.startsWith("__") && token.endsWith("__")) ->
                    out.add(RichPreviewToken(RichPreviewSpanKind.BOLD, token.substring(2, token.length - 2)))
                token.startsWith("~~") && token.endsWith("~~") ->
                    out.add(RichPreviewToken(RichPreviewSpanKind.STRIKE, token.substring(2, token.length - 2)))
                ((token.startsWith("*") && token.endsWith("*")) ||
                    (token.startsWith("_") && token.endsWith("_"))) && token.length >= 2 ->
                    out.add(RichPreviewToken(RichPreviewSpanKind.ITALIC, token.substring(1, token.length - 1)))
                else -> out.add(RichPreviewToken(RichPreviewSpanKind.TEXT, token))
            }
            last = match.range.last + 1
        }
        if (last < clean.length) {
            out.add(RichPreviewToken(RichPreviewSpanKind.TEXT, clean.substring(last)))
        }
        return out
    }

    private fun stripLeadingMediaPrefix(raw: String): Triple<PreviewMediaKind?, Int?, String> {
        val trimmed = raw.trimStart()
        PREVIEW_VOICE_CALL_PREFIX_REGEX.find(trimmed)?.let { m ->
            val inner = m.groupValues.getOrNull(1)?.trim().orEmpty()
            val trailing = trimmed.substring(m.range.last + 1).trimStart()
            val rest = if (inner.isNotEmpty() && trailing.isNotEmpty()) "$inner $trailing" else inner.ifEmpty { trailing }
            return Triple(PreviewMediaKind.VOICE_CALL, null, rest)
        }
        val specs = listOf(
            PREVIEW_VOICE_PREFIX_REGEX to PreviewMediaKind.VOICE,
            PREVIEW_IMAGE_PREFIX_REGEX to PreviewMediaKind.IMAGE,
            PREVIEW_VIDEO_PREFIX_REGEX to PreviewMediaKind.VIDEO,
            PREVIEW_FILE_PREFIX_REGEX to PreviewMediaKind.FILE
        )
        for ((rx, kind) in specs) {
            rx.find(trimmed)?.let { m ->
                val count = m.groupValues.getOrNull(1)?.toIntOrNull()?.takeIf { it > 1 }
                val rest = trimmed.substring(m.range.last + 1).trimStart()
                return Triple(kind, count, rest)
            }
        }
        return Triple(null, null, raw)
    }

    private fun extractLeadingToneTags(raw: String, max: Int = 2): Pair<List<String>, String> {
        val tags = ArrayList<String>()
        var rest = raw.trimStart()
        while (tags.size < max && rest.isNotEmpty()) {
            val m = PREVIEW_LEADING_TONE_REGEX.find(rest) ?: break
            val label = (1..3).firstNotNullOfOrNull { idx -> m.groupValues.getOrNull(idx)?.trim()?.takeIf { it.isNotEmpty() } }
                ?: break
            tags.add(label)
            rest = rest.substring(m.range.last + 1).trimStart()
        }
        return tags to rest
    }

    /** Parses a raw single-line snippet into structured media badge, leading prosody tags, and normalized body. */
    fun parseRichPreviewText(raw: String): ParsedRichPreview {
        val bounded = if (raw.length > 320) raw.substring(0, 320) else raw
        val (kind, count, stripped) = stripLeadingMediaPrefix(bounded)
        val noThink = stripThinkingTags(stripped).replace(PREVIEW_BR_REGEX, " ").trimStart()
        val (tones, rest) = extractLeadingToneTags(noThink)
        val normalized = normalizeInlineRichPreview(rest, alreadyStripped = true)
        val cappedBody = if (normalized.length > 200) normalized.substring(0, 200).trimEnd() + "…" else normalized
        return ParsedRichPreview(
            mediaKind = kind,
            mediaCount = count,
            toneTags = tones,
            body = cappedBody
        )
    }

    /** Parses an agent's sidebar preview cleanly across attachment captions, voice notes, and text messages. */
    fun parseRichPreview(
        agent: AgentSummary,
        groupKey: HomeGroupKey,
        @Suppress("UNUSED_PARAMETER") allAgents: List<AgentSummary>,
        isZh: Boolean
    ): ParsedRichPreview {
        val le = agent.lastEntry
        val leTextSlice = le?.text?.let { if (it.length > 320) it.substring(0, 320) else it }.orEmpty()
        val previewSlice = agent.lastMessagePreview?.let { if (it.length > 320) it.substring(0, 320) else it }.orEmpty()
        val cacheKey = buildString {
            append(agent.id).append('|')
            append(groupKey.ordinal).append('|')
            append(if (isZh) '1' else '0').append('|')
            append(agent.pendingAction?.kind.orEmpty()).append('|')
            append(le?.kind.orEmpty()).append('|')
            append(le?.count ?: 0).append('|')
            append(le?.kinds?.firstOrNull()?.kind.orEmpty()).append('|')
            append(leTextSlice).append('|')
            append(previewSlice).append('|')
            append(agent.title).append('|')
            append(agent.description)
        }
        synchronized(richPreviewCache) {
            richPreviewCache.get(cacheKey)?.let { return it }
        }
        val parsed = if (groupKey == HomeGroupKey.PENDING) {
            val label = when (agent.pendingAction?.kind) {
                "approval" -> if (isZh) "需要你审批操作" else "Approval required"
                "question" -> if (isZh) "等待你回答问题" else "Waiting for your answer"
                else -> if (isZh) "需要你的确认" else "Needs your attention"
            }
            ParsedRichPreview(body = label)
        } else if (le != null && le.kind == "attachment") {
            val count = le.count ?: 1
            val firstKind = le.kinds.firstOrNull()?.kind ?: "file"
            val mediaKind = PreviewMediaKind.fromAttachmentKind(firstKind)
            val rawPrev = previewSlice.trim()
            val (_, _, stripped) = stripLeadingMediaPrefix(rawPrev)
            val noThink = stripThinkingTags(stripped).replace(PREVIEW_BR_REGEX, " ").trimStart()
            val (tones, rest) = extractLeadingToneTags(noThink)
            val normalized = normalizeInlineRichPreview(rest, alreadyStripped = true)
            val cappedBody = if (normalized.length > 200) normalized.substring(0, 200).trimEnd() + "…" else normalized
            ParsedRichPreview(
                mediaKind = mediaKind,
                mediaCount = if (count > 1) count else null,
                toneTags = tones,
                body = cappedBody
            )
        } else if (le != null && le.kind == "text" && leTextSlice.isNotBlank()) {
            parseRichPreviewText(leTextSlice)
        } else {
            val raw = previewSlice.takeIf { it.isNotBlank() }
                ?: agent.title.takeIf { it.isNotBlank() }
                ?: agent.description.takeIf { it.isNotBlank() }
                ?: (if (isZh) "开始对话" else "Start a conversation")
            parseRichPreviewText(raw)
        }
        synchronized(richPreviewCache) {
            richPreviewCache.put(cacheKey, parsed)
        }
        return parsed
    }

    /** Strips raw Markdown syntax for clean single-line previews in Home rows and Search snippets. */
    fun stripMarkdownForPreview(raw: String): String {
        val noThink = stripThinkingTags(raw)
        if (noThink.isBlank()) return ""
        return noThink
            .replace(PREVIEW_FENCE_LANG_REGEX, " ")
            .replace("```", " ")
            .replace(PREVIEW_IMAGE_REGEX, "$1")
            .replace(PREVIEW_LINK_REGEX, "$1")
            .replace(PREVIEW_HEADING_PREFIX_REGEX, "")
            .replace(PREVIEW_QUOTE_PREFIX_REGEX, "")
            .replace(PREVIEW_LIST_PREFIX_REGEX, "")
            .replace(PREVIEW_INLINE_CODE_REGEX, "$1")
            .replace(PREVIEW_BOLD_STAR_REGEX, "$1")
            .replace(PREVIEW_BOLD_UNDER_REGEX, "$1")
            .replace(PREVIEW_STRIKE_REGEX, "$1")
            .replace(PREVIEW_ITALIC_STAR_REGEX, "$1")
            .replace(PREVIEW_ITALIC_UNDER_REGEX, "$1")
            .replace(PREVIEW_MULTI_SPACE_REGEX, " ")
            .trim()
    }

    private fun isAwaitingUserResponse(agent: AgentSummary): Boolean {
        val elem = agent.awaitingUserResponse ?: return false
        return when (elem) {
            is kotlinx.serialization.json.JsonNull -> false
            is kotlinx.serialization.json.JsonPrimitive -> elem.booleanOrNull ?: elem.contentOrNull?.isNotBlank() == true
            else -> true
        }
    }

    /** Builds a clean single-line agent preview with Markdown stripped. */
    fun buildAgentPreview(
        agent: AgentSummary,
        groupKey: HomeGroupKey,
        allAgents: List<AgentSummary>,
        isZh: Boolean
    ): String {
        if (groupKey == HomeGroupKey.PENDING || agent.pendingAction != null || isAwaitingUserResponse(agent)) {
            return if (isZh) "等待你的确认或回复" else "Needs your attention"
        }
        val activeStep = agent.activeProgress?.currentStep?.takeIf { it.isNotBlank() }
            ?: agent.activeProgress?.summary?.takeIf { it.isNotBlank() }
        if ((agent.isRunning || agent.isComposingMessage) && !activeStep.isNullOrBlank()) {
            return stripMarkdownForPreview(activeStep)
        }
        val rawText = agent.lastMessagePreview?.takeIf { it.isNotBlank() }
            ?: agent.lastEntry?.text?.takeIf { it.isNotBlank() }
            ?: ""
        val clean = stripMarkdownForPreview(rawText)
        if (clean.isNotEmpty()) {
            val authorId = agent.lastMessageAuthorId
            if (agent.isGroup && !authorId.isNullOrBlank()) {
                val authorName = allAgents.find { it.id == authorId }?.name?.takeIf { it.isNotBlank() }
                if (authorName != null) return "$authorName: $clean"
            }
            return clean
        }
        val lastEntry = agent.lastEntry
        if (lastEntry != null && lastEntry.kind != "text") {
            return when (lastEntry.kind) {
                "image" -> if (isZh) "[图片]" else "[Photo]"
                "video" -> if (isZh) "[视频]" else "[Video]"
                "audio" -> if (isZh) "[语音]" else "[Audio]"
                "voice-call" -> if (isZh) "[语音通话]" else "[Voice call]"
                else -> if (isZh) "[文件]" else "[File]"
            }
        }
        return agent.title.ifBlank { agent.description }.let { stripMarkdownForPreview(it) }
    }

    fun groupAgents(agents: List<AgentSummary>, pinnedIds: List<String>): GroupedAgents {
        val visible = agents.filter { !it.isHiddenFromSidebar }
        val pinOrder = pinnedIds.withIndex().associate { it.value to it.index }

        val pending = mutableListOf<AgentSummary>()
        val running = mutableListOf<AgentSummary>()
        val unread = mutableListOf<AgentSummary>()
        val read = mutableListOf<AgentSummary>()

        for (agent in visible) {
            when (classifyGroup(agent)) {
                HomeGroupKey.PENDING -> pending.add(agent)
                HomeGroupKey.RUNNING -> running.add(agent)
                HomeGroupKey.UNREAD -> unread.add(agent)
                HomeGroupKey.READ -> read.add(agent)
            }
        }

        val comparator = Comparator<AgentSummary> { a, b ->
            val pa = pinOrder[a.id]
            val pb = pinOrder[b.id]
            when {
                pa != null && pb != null -> pa.compareTo(pb)
                pa != null -> -1
                pb != null -> 1
                else -> b.sortTimestamp.compareTo(a.sortTimestamp)
            }
        }

        pending.sortWith(comparator)
        running.sortWith(comparator)
        unread.sortWith(comparator)
        read.sortWith(comparator)

        return GroupedAgents(pending = pending, running = running, unread = unread, read = read)
    }

    /** Flat default ("official") arrangement: pinned Bots first (in pin order), then newest activity. */
    fun flatSortAgents(agents: List<AgentSummary>, pinnedIds: List<String>): List<AgentSummary> {
        val visible = agents.filter { !it.isHiddenFromSidebar }
        val pinOrder = pinnedIds.withIndex().associate { it.value to it.index }
        return visible.sortedWith(Comparator { a, b ->
            val pa = pinOrder[a.id]
            val pb = pinOrder[b.id]
            when {
                pa != null && pb != null -> pa.compareTo(pb)
                pa != null -> -1
                pb != null -> 1
                else -> b.sortTimestamp.compareTo(a.sortTimestamp)
            }
        })
    }

    /**
     * Builds the official BOT-grouping sections:
     * 1. Collapsible Pinned section (if any visible Bots are pinned)
     * 2. Each custom SidebarSection in user order (preserving empty sections so users can rename/delete)
     * 3. Other Bots section for ungrouped & unpinned Bots (newest activity first)
     *
     * Returns an empty list only when there are no visible Bots and no custom sections; callers can
     * detect the clean ungrouped case via `pinned.isEmpty() && sidebarSections.isEmpty()`.
     */
    fun buildBotSections(
        agents: List<AgentSummary>,
        pinnedIds: List<String>,
        sidebarSections: List<SidebarSection>,
        pinnedTitle: String = "置顶",
        otherTitle: String = "其他 Bot"
    ): List<BotSectionGroup> {
        val visible = agents.filter { !it.isHiddenFromSidebar }
        val byId = visible.associateBy { it.id }
        val pinnedSet = linkedSetOf<String>()
        val pinnedAgents = mutableListOf<AgentSummary>()
        for (pid in pinnedIds) {
            val a = byId[pid] ?: continue
            if (pinnedSet.add(pid)) pinnedAgents.add(a)
        }

        val assignedToCustom = mutableSetOf<String>()
        val groups = mutableListOf<BotSectionGroup>()

        if (pinnedAgents.isNotEmpty()) {
            groups.add(
                BotSectionGroup(
                    id = "__pinned__",
                    name = pinnedTitle,
                    agents = pinnedAgents,
                    isPinned = true
                )
            )
        }

        for (sec in sidebarSections) {
            val secAgents = mutableListOf<AgentSummary>()
            val seenInSec = mutableSetOf<String>()
            for (aid in sec.agentIds) {
                val a = byId[aid] ?: continue
                if (seenInSec.add(aid)) {
                    secAgents.add(a)
                    assignedToCustom.add(aid)
                }
            }
            groups.add(
                BotSectionGroup(
                    id = "sec_${sec.id}",
                    name = sec.displayTitle.ifBlank { sec.id },
                    agents = secAgents,
                    section = sec
                )
            )
        }

        val otherAgents = visible
            .filter { it.id !in pinnedSet && it.id !in assignedToCustom }
            .sortedByDescending { it.sortTimestamp }

        if (otherAgents.isNotEmpty()) {
            groups.add(
                BotSectionGroup(
                    id = "__other__",
                    name = otherTitle,
                    agents = otherAgents,
                    isOther = true
                )
            )
        }

        return groups
    }

    fun hasActiveBackgroundWork(agent: AgentSummary): Boolean {
        val prog = agent.activeProgress ?: return false
        val bgCount = ((prog.runningWorkers ?: 0) + (prog.runningJobs ?: 0)).coerceAtLeast(0)
        if (bgCount > 0 || prog.workersPreview.isNotEmpty()) return true
        return prog.phase.equals("working", ignoreCase = true) &&
            (prog.lane.equals("worker", ignoreCase = true) || prog.kind.equals("workers", ignoreCase = true))
    }

    fun classifyGroup(agent: AgentSummary): HomeGroupKey {
        if (agent.pendingAction != null || isAwaitingUserResponse(agent)) {
            return HomeGroupKey.PENDING
        }
        if (agent.isRunning || agent.isComposingMessage || hasActiveBackgroundWork(agent)) {
            return HomeGroupKey.RUNNING
        }
        val unreadByTime = (agent.lastMessageAt ?: 0L) > agent.lastViewedAt &&
            agent.lastMessageAuthorId != "user" &&
            agent.lastMessagePreviewSource != "user" &&
            (agent.lastMessageId != null || agent.newestEntryId != null)
        if (agent.hasUnread || agent.unreadCount > 0 || unreadByTime) {
            return HomeGroupKey.UNREAD
        }
        return HomeGroupKey.READ
    }

    fun shouldShowUnreadDot(agent: AgentSummary, groupKey: HomeGroupKey = classifyGroup(agent)): Boolean {
        if (groupKey == HomeGroupKey.RUNNING || groupKey == HomeGroupKey.PENDING) return false
        return groupKey == HomeGroupKey.UNREAD || agent.hasUnread || agent.unreadCount > 0
    }

    fun isBadgeUnread(agent: AgentSummary): Boolean {
        if (agent.isHiddenFromSidebar) return false
        val g = classifyGroup(agent)
        return g == HomeGroupKey.UNREAD || g == HomeGroupKey.PENDING
    }

    fun countOtherUnreadAgents(agents: List<AgentSummary>, currentAgentId: String): Int =
        agents.count { a -> a.id != currentAgentId && isBadgeUnread(a) }

    fun computePendingAction(entries: List<TranscriptEntry>, nowMs: Long = System.currentTimeMillis()): PendingAction? {
        val tail = entries.takeLast(48)
        var lastBotChatTs: Long? = null
        for (i in tail.indices.reversed()) {
            val e = tail[i]
            if (e.branched == true) continue
            val ch = e.channel
            if (!ch.isNullOrBlank() && OFF_CHAT_CHANNEL_PREFIXES.any { ch.startsWith(it) }) continue

            if (e.kind == "user-attachment" || (e.kind == "message" && e.role == "user")) {
                return null
            }
            if (e.kind == "send-message") {
                val msg = e.message
                val msgType = msg?.get("type")?.str.orEmpty()
                if (msgType == "widget") {
                    if (
                        e.respondedValue != null ||
                        e.widgetDismissed == true ||
                        e.resolved == true ||
                        msg?.get("widgetDismissed")?.boolVal == true ||
                        msg?.get("dismissed")?.boolVal == true
                    ) {
                        return null
                    }
                    val prompt = msg?.get("widget")?.let { it as? JsonObject }?.get("prompt")?.str
                        ?: msg?.get("prompt")?.str
                    if (!prompt.isNullOrBlank()) {
                        val laterBot = lastBotChatTs
                        if (laterBot == null || (laterBot - e.effectiveTimestampMs) <= 120_000L) {
                            return PendingAction("question", e.effectiveTimestampMs, e.id)
                        }
                    }
                } else if (msgType == "user-form") {
                    if (
                        e.formResolution != null ||
                        e.widgetDismissed == true ||
                        e.resolved == true ||
                        msg?.get("dismissed")?.boolVal == true
                    ) {
                        return null
                    }
                    val laterBot = lastBotChatTs
                    if (laterBot == null || (laterBot - e.effectiveTimestampMs) <= 120_000L) {
                        return PendingAction("question", e.effectiveTimestampMs, e.id)
                    }
                } else if (msgType in APPROVAL_TYPES) {
                    val stateObj = extractApprovalStateObject(msg, msgType)
                    val status = stateObj?.get("status")?.str ?: "pending"
                    val exp = stateObj?.get("expiresAtMs")?.longVal ?: stateObj?.get("expiresAt")?.longVal
                    val expired = exp != null && exp > 0L && nowMs >= exp
                    if (status == "pending" && !expired) {
                        return PendingAction("approval", e.effectiveTimestampMs, e.id)
                    }
                } else {
                    if (lastBotChatTs == null) {
                        lastBotChatTs = e.effectiveTimestampMs
                    }
                }
            } else if (e.kind == "message" && e.role == "assistant") {
                if (lastBotChatTs == null) {
                    lastBotChatTs = e.effectiveTimestampMs
                }
            }
        }
        return null
    }

    fun normalizeTranscript(
        entries: List<TranscriptEntry>,
        nowMs: Long = System.currentTimeMillis(),
        threadCounts: Map<String, Int> = emptyMap(),
        includeBranched: Boolean = false
    ): List<NormalizedChatItem> {
        val resultMap = mutableMapOf<String, TranscriptEntry>()
        for (entry in entries) {
            if (entry.kind == "tool-result" && !entry.toolCallId.isNullOrBlank()) {
                resultMap[entry.toolCallId] = entry
            }
        }

        val out = mutableListOf<NormalizedChatItem>()
        val pendingToolBatch = mutableListOf<NormalizedChatItem.ToolCallItem>()
        var toolBatchAnchor: TranscriptEntry? = null
        val lastMergedTsByAnchorKey = mutableMapOf<String, Long>()
        val imageExts = setOf("png", "jpg", "jpeg", "webp", "gif", "heic", "heif", "avif", "bmp", "jfif")
        val videoExts = setOf("mp4", "mov", "webm", "mkv", "avi", "m4v", "ogv")

        fun isImageAttachmentRef(ref: AttachmentRef): Boolean {
            val mime = ref.resolvedMime.orEmpty()
            val kind = ref.kind.orEmpty()
            if (kind.equals("image", ignoreCase = true) || mime.startsWith("image/", ignoreCase = true)) return true
            return ref.resolvedName.substringAfterLast('.', "").lowercase() in imageExts
        }

        fun isVideoAttachmentRef(ref: AttachmentRef): Boolean {
            val mime = ref.resolvedMime.orEmpty()
            val kind = ref.kind.orEmpty()
            if (kind.equals("video", ignoreCase = true) || mime.startsWith("video/", ignoreCase = true)) return true
            return ref.resolvedName.substringAfterLast('.', "").lowercase() in videoExts
        }

        fun mergeReactionMaps(
            a: Map<String, List<String>>,
            b: Map<String, List<String>>
        ): Map<String, List<String>> {
            if (a.isEmpty()) return b
            if (b.isEmpty()) return a
            val merged = LinkedHashMap<String, MutableSet<String>>()
            for ((emoji, users) in a) merged.getOrPut(emoji) { LinkedHashSet() }.addAll(users)
            for ((emoji, users) in b) merged.getOrPut(emoji) { LinkedHashSet() }.addAll(users)
            return merged.mapValues { it.value.toList() }
        }

        fun flushToolBatch() {
            if (pendingToolBatch.isEmpty()) return
            val anchor = toolBatchAnchor ?: return
            out.add(
                NormalizedChatItem.ToolGroup(
                    entryId = anchor.id,
                    seq = anchor.seq,
                    timestampMs = anchor.effectiveTimestampMs,
                    items = pendingToolBatch.toList()
                )
            )
            pendingToolBatch.clear()
            toolBatchAnchor = null
        }

        for (entry in entries) {
            if (entry.branched == true && !includeBranched) continue
            val ch = entry.channel
            if (!ch.isNullOrBlank() && OFF_CHAT_CHANNEL_PREFIXES.any { ch.startsWith(it) }) continue
            if (entry.kind in INVISIBLE_KINDS) continue
            if (entry.kind == "tool-result") continue

            if (entry.kind == "tool-call") {
                val tcId = entry.toolCallId ?: entry.id
                val res = resultMap[tcId]
                val status = when {
                    res?.isError == true -> "error"
                    res != null -> "done"
                    !entry.status.isNullOrBlank() -> entry.status
                    else -> "running"
                }
                if (toolBatchAnchor == null) toolBatchAnchor = entry
                pendingToolBatch.add(
                    NormalizedChatItem.ToolCallItem(
                        entryId = entry.id,
                        toolCallId = tcId,
                        name = entry.name ?: "tool",
                        status = status,
                        inputJson = prettyElement(entry.input),
                        outputJson = res?.output?.let { prettyElement(it) },
                        isError = res?.isError == true || status == "error"
                    )
                )
                continue
            }

            flushToolBatch()

            val resolvedReplyCount = maxOf(entry.replyCount, threadCounts[entry.id] ?: 0)

            when (entry.kind) {
                "voice-call", "voice-call-receipt" -> {
                    out.add(normalizeVoiceCallReceipt(entry, entry.message))
                }
                "message" -> {
                    if (entry.role == "system") continue
                    val isUser = entry.role == "user"
                    val (parsedFromAgent, parsedFromName) = parseAgentRef(entry.fromAgent ?: entry.message?.get("fromAgent"))
                    val parsedToAgent = entry.toAgent ?: parseAgentRef(entry.message?.get("toAgent")).first
                    val richElem = entry.richText ?: entry.richTextSnake ?: entry.message?.get("richText") ?: entry.message?.get("rich_text")
                    val plainContent = entry.content
                        ?: extractTextFromJsonElement(entry.message?.get("content"))
                        ?: extractTextFromJsonElement(entry.message?.get("text"))
                        ?: entry.text
                    val rawResolved = resolveEntryContent(plainContent, richElem)
                    val resolvedContent = if (isUser) rawResolved else stripThinkingTags(rawResolved)
                    val parsedAttachments = entry.allAttachments()
                    val isStreaming = entry.isStreaming == true
                    if (!isUser && resolvedContent.isBlank() && parsedAttachments.isEmpty() &&
                        entry.replyTo.isNullOrBlank() && parsedFromAgent == null && parsedToAgent == null && !isStreaming
                    ) {
                        continue
                    }
                    out.add(
                        NormalizedChatItem.MessageBubble(
                            entryId = entry.id,
                            seq = entry.seq,
                            timestampMs = entry.effectiveTimestampMs,
                            isUser = isUser,
                            content = resolvedContent,
                            isStreaming = isStreaming,
                            author = entry.author,
                            senderName = entry.senderName,
                            attachments = parsedAttachments,
                            replyTo = entry.replyTo,
                            localStatus = entry.localStatus,
                            localError = entry.localError,
                            clientNonce = entry.clientNonce,
                            isDeletable = isDeletable(entry),
                            reactions = normalizeReactions(entry.reactions),
                            feedback = entry.feedback,
                            branched = entry.branched == true,
                            replyCount = resolvedReplyCount,
                            editedAtMs = entry.editedAtMs,
                            fromAgent = parsedFromAgent,
                            fromAgentName = parsedFromName,
                            toAgent = parsedToAgent,
                            voiceMemo = entry.voiceMemo || entry.voiceMemoCamel ||
                                (entry.message?.get("voice_memo")?.boolVal == true) ||
                                (entry.message?.get("voiceMemo")?.boolVal == true)
                        )
                    )
                }
                "agent-message" -> {
                    val isUser = entry.role == "user"
                    val (parsedFromAgent, parsedFromName) = parseAgentRef(entry.fromAgent ?: entry.message?.get("fromAgent"))
                    val parsedToAgent = entry.toAgent ?: parseAgentRef(entry.message?.get("toAgent")).first
                    val richElem = entry.richText ?: entry.richTextSnake ?: entry.message?.get("richText") ?: entry.message?.get("rich_text")
                    val plainContent = entry.content
                        ?: extractTextFromJsonElement(entry.message?.get("content"))
                        ?: extractTextFromJsonElement(entry.message?.get("text"))
                        ?: entry.text
                    val rawResolved = resolveEntryContent(plainContent, richElem)
                    val resolvedContent = if (isUser) rawResolved else stripThinkingTags(rawResolved)
                    val parsedAttachments = entry.allAttachments()
                    val isStreaming = entry.streaming == true || entry.isStreaming == true
                    if (!isUser && resolvedContent.isBlank() && parsedAttachments.isEmpty() &&
                        entry.replyTo.isNullOrBlank() && parsedFromAgent == null && parsedToAgent == null && !isStreaming
                    ) {
                        continue
                    }
                    out.add(
                        NormalizedChatItem.MessageBubble(
                            entryId = entry.id,
                            seq = entry.seq,
                            timestampMs = entry.effectiveTimestampMs,
                            isUser = isUser,
                            content = resolvedContent,
                            isStreaming = isStreaming,
                            author = entry.author,
                            senderName = entry.senderName,
                            attachments = parsedAttachments,
                            replyTo = entry.replyTo,
                            localStatus = entry.localStatus,
                            localError = entry.localError,
                            clientNonce = entry.clientNonce,
                            isDeletable = true,
                            reactions = normalizeReactions(entry.reactions),
                            feedback = entry.feedback,
                            branched = entry.branched == true,
                            replyCount = resolvedReplyCount,
                            editedAtMs = entry.editedAtMs,
                            fromAgent = parsedFromAgent,
                            fromAgentName = parsedFromName,
                            toAgent = parsedToAgent,
                            voiceMemo = entry.voiceMemo || entry.voiceMemoCamel ||
                                (entry.message?.get("voice_memo")?.boolVal == true) ||
                                (entry.message?.get("voiceMemo")?.boolVal == true)
                        )
                    )
                }
                "send-message" -> {
                    val msg = entry.message
                    val msgType = msg?.get("type")?.str ?: "text"
                    val msgChannel = msg?.get("channel")?.str
                    if (!msgChannel.isNullOrBlank() && OFF_CHAT_CHANNEL_PREFIXES.any { msgChannel.startsWith(it) }) {
                        continue
                    }
                    when {
                        msgType == "voice-call-receipt" || msgType == "voice-call" -> {
                            out.add(normalizeVoiceCallReceipt(entry, msg))
                        }
                        msgType in APPROVAL_TYPES -> {
                            out.add(normalizeApprovalFromWire(entry, msg, msgType, nowMs))
                        }
                        msgType == "widget" || msgType == "user-form" -> {
                            out.add(normalizeFormFromWire(entry, msg, msgType))
                        }
                        msgType == "routine-suggestion" -> {
                            out.add(normalizeRoutineSuggestion(entry, msg))
                        }
                        msgType == "render-card" || msg?.get("card") is JsonObject -> {
                            out.add(normalizeRichCard(entry, msg))
                        }
                        else -> {
                            val rawTxt = extractTextFromJsonElement(msg?.get("content"))
                                ?: extractTextFromJsonElement(msg?.get("text"))
                                ?: extractTextFromJsonElement(msg?.get("caption"))
                                ?: entry.content
                                ?: entry.text
                            val richElem = entry.richText ?: entry.richTextSnake ?: msg?.get("richText") ?: msg?.get("rich_text")
                            val txt = resolveEntryContent(rawTxt, richElem)
                            val parsedAttachments = entry.allAttachments()
                            val msgTypeLower = msgType.lowercase()
                            val resolvedTxt = if (msgTypeLower == "attachment" && txt.isBlank() && parsedAttachments.isEmpty()) {
                                val rawLinkUrl = msg?.get("url")?.str?.trim().orEmpty()
                                if (rawLinkUrl.startsWith("http://", ignoreCase = true) ||
                                    rawLinkUrl.startsWith("https://", ignoreCase = true)
                                ) {
                                    rawLinkUrl
                                } else {
                                    continue
                                }
                            } else {
                                stripThinkingTags(txt)
                            }
                            val (parsedFromAgent, parsedFromName) = parseAgentRef(entry.fromAgent ?: msg?.get("fromAgent"))
                            val parsedToAgent = entry.toAgent ?: parseAgentRef(msg?.get("toAgent")).first
                            val isStreaming = entry.streaming == true
                            val isVoiceMemoEntry = entry.voiceMemo || entry.voiceMemoCamel ||
                                (msg?.get("voice_memo")?.boolVal == true) ||
                                (msg?.get("voiceMemo")?.boolVal == true) ||
                                msgTypeLower in setOf("voice", "voice-memo", "voice_memo")
                            val isBotImageMessage = msgTypeLower in setOf("image", "photo") &&
                                parsedAttachments.isNotEmpty() &&
                                parsedAttachments.all(::isImageAttachmentRef) &&
                                parsedFromAgent == null &&
                                parsedToAgent == null &&
                                !isStreaming &&
                                !isVoiceMemoEntry
                            val isBotVideoMessage = msgTypeLower == "video" &&
                                parsedAttachments.isNotEmpty() &&
                                parsedAttachments.all(::isVideoAttachmentRef) &&
                                parsedFromAgent == null &&
                                parsedToAgent == null &&
                                !isStreaming &&
                                !isVoiceMemoEntry

                            if (isBotImageMessage || isBotVideoMessage) {
                                val entryCaption = resolvedTxt.trim().takeIf { it.isNotBlank() }
                                val captionedAttachments = parsedAttachments.mapIndexed { idx, att ->
                                    att.copy(
                                        caption = att.caption?.takeIf { it.isNotBlank() } ?: if (idx == 0) entryCaption else null,
                                        sourceEntryId = att.sourceEntryId ?: entry.id
                                    )
                                }
                                if (isBotImageMessage && entry.replyTo.isNullOrBlank() && entry.editedAtMs == null) {
                                    var prevIdx = out.lastIndex
                                    while (prevIdx >= 0) {
                                        val cand = out[prevIdx]
                                        if (cand is NormalizedChatItem.ToolGroup && extractCuaScreenshots(cand).isEmpty()) {
                                            prevIdx--
                                        } else {
                                            break
                                        }
                                    }
                                    val prevBubble = if (prevIdx >= 0) out[prevIdx] as? NormalizedChatItem.MessageBubble else null
                                    if (prevBubble != null &&
                                        !prevBubble.isUser &&
                                        prevBubble.isMediaCaptioned &&
                                        prevBubble.content.isBlank() &&
                                        prevBubble.attachments.isNotEmpty() &&
                                        prevBubble.attachments.all(::isImageAttachmentRef) &&
                                        prevBubble.editedAtMs == null &&
                                        prevBubble.fromAgent == null &&
                                        prevBubble.toAgent == null &&
                                        prevBubble.author?.id == entry.author?.id &&
                                        prevBubble.senderName == entry.senderName
                                    ) {
                                        val prevRefTs = lastMergedTsByAnchorKey[prevBubble.key] ?: prevBubble.timestampMs
                                        val sameRequest = !entry.requestId.isNullOrBlank() && prevBubble.requestId == entry.requestId
                                        val withinWindow = kotlin.math.abs(entry.effectiveTimestampMs - prevRefTs) <= 120_000L
                                        if (sameRequest || withinWindow) {
                                            out[prevIdx] = prevBubble.copy(
                                                attachments = prevBubble.attachments + captionedAttachments,
                                                mergedEntryIds = prevBubble.mergedEntryIds.ifEmpty { listOf(prevBubble.entryId) } + entry.id,
                                                reactions = mergeReactionMaps(prevBubble.reactions, normalizeReactions(entry.reactions))
                                            )
                                            lastMergedTsByAnchorKey[prevBubble.key] = entry.effectiveTimestampMs
                                            continue
                                        }
                                    }
                                }
                                val item = NormalizedChatItem.MessageBubble(
                                    entryId = entry.id,
                                    seq = entry.seq,
                                    timestampMs = entry.effectiveTimestampMs,
                                    isUser = false,
                                    content = "",
                                    isStreaming = false,
                                    author = entry.author,
                                    senderName = entry.senderName,
                                    attachments = captionedAttachments,
                                    replyTo = entry.replyTo,
                                    localStatus = null,
                                    localError = null,
                                    clientNonce = entry.clientNonce,
                                    isDeletable = true,
                                    reactions = normalizeReactions(entry.reactions),
                                    feedback = entry.feedback,
                                    branched = entry.branched == true,
                                    replyCount = resolvedReplyCount,
                                    editedAtMs = entry.editedAtMs,
                                    fromAgent = parsedFromAgent,
                                    fromAgentName = parsedFromName,
                                    toAgent = parsedToAgent,
                                    voiceMemo = false,
                                    requestId = entry.requestId,
                                    mergedEntryIds = listOf(entry.id),
                                    isMediaCaptioned = true
                                )
                                out.add(item)
                                if (isBotImageMessage) {
                                    lastMergedTsByAnchorKey[item.key] = entry.effectiveTimestampMs
                                }
                                continue
                            }

                            if (resolvedTxt.isBlank() && parsedAttachments.isEmpty() &&
                                entry.replyTo.isNullOrBlank() && parsedFromAgent == null && parsedToAgent == null && !isStreaming
                            ) {
                                continue
                            }
                            out.add(
                                NormalizedChatItem.MessageBubble(
                                    entryId = entry.id,
                                    seq = entry.seq,
                                    timestampMs = entry.effectiveTimestampMs,
                                    isUser = false,
                                    content = resolvedTxt,
                                    isStreaming = isStreaming,
                                    author = entry.author,
                                    senderName = entry.senderName,
                                    attachments = parsedAttachments,
                                    replyTo = entry.replyTo,
                                    localStatus = null,
                                    localError = null,
                                    clientNonce = entry.clientNonce,
                                    isDeletable = true,
                                    reactions = normalizeReactions(entry.reactions),
                                    feedback = entry.feedback,
                                    branched = entry.branched == true,
                                    replyCount = resolvedReplyCount,
                                    editedAtMs = entry.editedAtMs,
                                    fromAgent = parsedFromAgent,
                                    fromAgentName = parsedFromName,
                                    toAgent = parsedToAgent,
                                    voiceMemo = isVoiceMemoEntry
                                )
                            )
                        }
                    }
                }
                "user-attachment" -> {
                    val firstAtt = entry.attachments?.firstOrNull()
                    val msgObj = entry.message
                    val resolvedFilePath = entry.filePath ?: firstAtt?.resolvedPath.orEmpty()
                    val resolvedFileName = entry.fileName ?: firstAtt?.resolvedName ?: entry.filePath?.substringAfterLast('/') ?: "attachment"
                    val resolvedMime = entry.resolvedMimeType ?: firstAtt?.resolvedMime
                    val attSize = entry.resolvedSizeBytes
                        ?: msgObj?.get("sizeBytes")?.longVal
                        ?: msgObj?.get("size_bytes")?.longVal
                        ?: firstAtt?.resolvedSizeBytes
                    val attDur = entry.resolvedDurationMs
                        ?: msgObj?.get("durationMs")?.longVal
                        ?: msgObj?.get("duration_ms")?.longVal
                        ?: firstAtt?.resolvedDurationMs
                    val attW = entry.width ?: msgObj?.get("width")?.intVal ?: firstAtt?.width
                    val attH = entry.height ?: msgObj?.get("height")?.intVal ?: firstAtt?.height
                    val attPeaks = entry.peaks
                        ?: (msgObj?.get("peaks") as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.floatOrNull }
                        ?: firstAtt?.peaks
                    val attTranscript = entry.transcript
                        ?: msgObj?.get("transcript")?.str
                        ?: firstAtt?.transcript
                    val attBatchId = entry.batchId?.takeIf { it.isNotBlank() }
                        ?: msgObj?.get("batchId")?.str?.takeIf { it.isNotBlank() }
                        ?: msgObj?.get("batch_id")?.str?.takeIf { it.isNotBlank() }
                    val extLower = resolvedFileName.substringAfterLast('.', "").lowercase()
                    val isImage = (resolvedMime?.startsWith("image/", ignoreCase = true) == true) ||
                        extLower in setOf("png", "jpg", "jpeg", "webp", "gif", "heic", "avif")
                    val isVoice = entry.voiceMemo || entry.voiceMemoCamel ||
                        (msgObj?.get("voice_memo")?.boolVal == true) ||
                        (msgObj?.get("voiceMemo")?.boolVal == true) ||
                        (attPeaks?.isNotEmpty() == true) ||
                        (!attTranscript.isNullOrBlank() && (resolvedMime?.startsWith("audio/", ignoreCase = true) == true || extLower in setOf("m4a", "ogg", "opus", "aac", "webm"))) ||
                        (resolvedFileName.lowercase().startsWith("voice") && extLower in setOf("m4a", "ogg", "opus", "aac", "webm"))
                    val curRef = AttachmentRef(
                        path = resolvedFilePath,
                        fileName = resolvedFileName,
                        mimeType = resolvedMime,
                        width = attW,
                        height = attH,
                        sizeBytes = attSize,
                        durationMs = attDur,
                        peaks = attPeaks,
                        transcript = attTranscript
                    )
                    val prevTile = out.lastOrNull() as? NormalizedChatItem.UserAttachmentTile
                    val prevIsImage = prevTile != null && (
                        (prevTile.mimeType?.startsWith("image/", ignoreCase = true) == true) ||
                            prevTile.fileName.substringAfterLast('.', "").lowercase() in setOf("png", "jpg", "jpeg", "webp", "gif", "heic", "avif")
                        )
                    val canMergeImageBatch = isImage && prevIsImage && prevTile != null && (
                        (attBatchId != null && prevTile.batchId == attBatchId) ||
                            (attBatchId == null && prevTile.batchId == null &&
                                kotlin.math.abs(entry.effectiveTimestampMs - prevTile.timestampMs) <= 60_000L)
                        )
                    if (canMergeImageBatch && prevTile != null) {
                        val existingRefs = prevTile.attachments.ifEmpty {
                            listOf(
                                AttachmentRef(
                                    path = prevTile.filePath,
                                    fileName = prevTile.fileName,
                                    mimeType = prevTile.mimeType,
                                    width = prevTile.width,
                                    height = prevTile.height,
                                    sizeBytes = prevTile.sizeBytes,
                                    durationMs = prevTile.durationMs,
                                    peaks = prevTile.peaks,
                                    transcript = prevTile.transcript
                                )
                            )
                        }
                        out[out.lastIndex] = prevTile.copy(
                            attachments = existingRefs + curRef
                        )
                    } else {
                        out.add(
                            NormalizedChatItem.UserAttachmentTile(
                                entryId = entry.id,
                                seq = entry.seq,
                                timestampMs = entry.effectiveTimestampMs,
                                filePath = resolvedFilePath,
                                fileName = resolvedFileName,
                                mimeType = resolvedMime,
                                localStatus = entry.localStatus,
                                localError = entry.localError,
                                clientNonce = entry.clientNonce,
                                sizeBytes = attSize,
                                durationMs = attDur,
                                width = attW,
                                height = attH,
                                peaks = attPeaks,
                                transcript = attTranscript,
                                reactions = normalizeReactions(entry.reactions),
                                attachments = listOf(curRef),
                                batchId = attBatchId,
                                voiceMemo = isVoice
                            )
                        )
                    }
                }
                "reasoning", "thinking" -> {
                    // Internal reasoning / thinking entries are never surfaced in chat transcripts.
                    continue
                }
                "approval" -> {
                    val apprType = entry.approvalType ?: "auto-review-approval"
                    val reqId = entry.requestId?.takeIf { it.isNotBlank() }
                        ?: entry.message?.get("handoffRequestId")?.str?.takeIf { it.isNotBlank() }
                        ?: entry.message?.get("requestId")?.str?.takeIf { it.isNotBlank() }
                    out.add(
                        NormalizedChatItem.ApprovalCard(
                            entryId = entry.id,
                            seq = entry.seq,
                            timestampMs = entry.effectiveTimestampMs,
                            approvalType = apprType,
                            status = entry.status ?: "pending",
                            title = entry.title ?: "Approval required",
                            subtitle = entry.subtitle,
                            detail = entry.detail,
                            expiresAtMs = entry.expiresAtMs,
                            actions = defaultApprovalActions(),
                            reason = entry.reason,
                            isCredentialRequest = apprType == "credential-request",
                            handoffRequestId = reqId,
                            requestId = reqId ?: entry.id,
                            source = entry.source
                        )
                    )
                }
                "form" -> {
                    val wireType = entry.formType
                        ?: entry.message?.get("type")?.str
                        ?: if (entry.message?.get("form") != null) "user-form" else "widget"
                    out.add(normalizeFormFromWire(entry, entry.message, wireType))
                }
                "routine-suggestion" -> {
                    out.add(normalizeRoutineSuggestion(entry, entry.message))
                }
                "render-card" -> {
                    out.add(normalizeRichCard(entry, entry.message))
                }
                "handoff" -> {
                    val reqId = entry.requestId?.takeIf { it.isNotBlank() }
                        ?: entry.message?.get("handoffRequestId")?.str?.takeIf { it.isNotBlank() }
                        ?: entry.message?.get("requestId")?.str?.takeIf { it.isNotBlank() }
                        ?: entry.id
                    out.add(
                        NormalizedChatItem.HandoffBanner(
                            entryId = entry.id,
                            seq = entry.seq,
                            timestampMs = entry.effectiveTimestampMs,
                            reason = entry.reason ?: "",
                            target = entry.target ?: "box",
                            vncUrl = entry.vncUrl,
                            resolved = entry.resolved == true,
                            handoffRequestId = reqId
                        )
                    )
                }
                "subagent" -> {
                    val (parsedFrom, _) = parseAgentRef(entry.fromAgent ?: entry.message?.get("fromAgent"))
                    val parsedTo = entry.toAgent ?: parseAgentRef(entry.message?.get("toAgent")).first
                    out.add(
                        NormalizedChatItem.SubagentRow(
                            entryId = entry.id,
                            seq = entry.seq,
                            timestampMs = entry.effectiveTimestampMs,
                            subagentId = entry.subagentId ?: entry.id,
                            name = entry.name ?: "Subagent",
                            status = entry.status ?: "running",
                            summary = entry.summary,
                            fromAgentId = parsedFrom?.id,
                            toAgentId = parsedTo?.id,
                            promptText = entry.prompt ?: entry.content ?: entry.message?.get("prompt")?.str
                        )
                    )
                }
                "context-compaction" -> {
                    out.add(
                        NormalizedChatItem.CompactionDivider(
                            entryId = entry.id,
                            seq = entry.seq,
                            timestampMs = entry.effectiveTimestampMs,
                            tokensBefore = entry.tokensBefore,
                            tokensAfter = entry.tokensAfter
                        )
                    )
                }
                "turn-ended" -> {
                    if (entry.status == "error" && !entry.error.isNullOrBlank()) {
                        out.add(
                            NormalizedChatItem.TurnErrorChip(
                                entryId = entry.id,
                                seq = entry.seq,
                                timestampMs = entry.effectiveTimestampMs,
                                errorText = entry.error
                            )
                        )
                    }
                }
                else -> {
                    val internalTelemetryKinds = setOf(
                        "usage", "token-usage", "metrics", "heartbeat", "meta",
                        "model-switched", "model-config", "session-started",
                        "tool-result", "turn-started", "turn-ended"
                    )
                    if (entry.call != null) {
                        out.add(normalizeVoiceCallReceipt(entry, entry.message))
                    } else if (entry.kind.lowercase() !in internalTelemetryKinds) {
                        val fallbackText = entry.content?.takeIf { it.isNotBlank() }
                            ?: entry.text?.takeIf { it.isNotBlank() }
                            ?: extractTextFromJsonElement(entry.message?.get("content"))?.takeIf { it.isNotBlank() }
                            ?: extractTextFromJsonElement(entry.message?.get("text"))?.takeIf { it.isNotBlank() }
                        val fallbackAtts = entry.allAttachments()
                        val isMsgRole = entry.role in setOf("user", "assistant")
                        val isUserMsg = entry.role == "user" || entry.kind == "user" || entry.kind == "user-message"
                        val cleanedFallback = if (isUserMsg) fallbackText.orEmpty() else stripThinkingTags(fallbackText.orEmpty())
                        if (isMsgRole || cleanedFallback.isNotBlank() || fallbackAtts.isNotEmpty()) {
                            if (!isUserMsg && cleanedFallback.isBlank() && fallbackAtts.isEmpty() &&
                                entry.replyTo.isNullOrBlank() && entry.isStreaming != true && entry.streaming != true
                            ) {
                                continue
                            }
                            out.add(
                                NormalizedChatItem.MessageBubble(
                                    entryId = entry.id,
                                    seq = entry.seq,
                                    timestampMs = entry.effectiveTimestampMs,
                                    isUser = isUserMsg,
                                    content = cleanedFallback,
                                    isStreaming = entry.isStreaming == true || entry.streaming == true,
                                    author = entry.author,
                                    senderName = entry.senderName,
                                    attachments = fallbackAtts,
                                    replyTo = entry.replyTo,
                                    localStatus = entry.localStatus,
                                    localError = entry.localError,
                                    clientNonce = entry.clientNonce,
                                    isDeletable = false,
                                    reactions = normalizeReactions(entry.reactions),
                                    feedback = entry.feedback,
                                    branched = entry.branched == true,
                                    replyCount = resolvedReplyCount,
                                    editedAtMs = entry.editedAtMs
                                )
                            )
                        }
                    }
                    // Unknown non-message kinds are preserved in state and rendered as nothing (API_CONTRACT §6.1).
                }
            }
        }
        flushToolBatch()
        return out
    }

    private fun parseVoiceCallTurns(arr: JsonArray?, entryId: String): List<VoiceCallTurn> {
        if (arr == null) return emptyList()
        return arr.mapIndexedNotNull { idx, elem ->
            val obj = elem as? JsonObject ?: return@mapIndexedNotNull null
            val text = obj["text"]?.str ?: obj["content"]?.str ?: return@mapIndexedNotNull null
            val atMs = obj["atMs"]?.longVal ?: 0L
            VoiceCallTurn(
                id = obj["id"]?.str ?: "$entryId-t$idx",
                speaker = obj["speaker"]?.str ?: obj["role"]?.str ?: "assistant",
                text = text,
                atMs = atMs,
                timestampMs = obj["timestampMs"]?.longVal ?: atMs,
                hasCachedAudio = obj["hasCachedAudio"]?.boolVal == true
            )
        }
    }

    private fun normalizeVoiceCallReceipt(
        entry: TranscriptEntry,
        msg: JsonObject?
    ): NormalizedChatItem.VoiceCallReceipt {
        val callObj = entry.call
        val nestedCall = msg?.get("call") as? JsonObject
        val src = nestedCall ?: msg
        val turns: List<VoiceCallTurn> = when {
            callObj != null && callObj.turns.isNotEmpty() -> callObj.turns
            src != null && (src["turns"] as? JsonArray)?.isNotEmpty() == true ->
                parseVoiceCallTurns(src["turns"] as? JsonArray, entry.id)
            (entry.turns as? JsonArray)?.isNotEmpty() == true ->
                parseVoiceCallTurns(entry.turns as? JsonArray, entry.id)
            (msg?.get("turns") as? JsonArray)?.isNotEmpty() == true ->
                parseVoiceCallTurns(msg?.get("turns") as? JsonArray, entry.id)
            else -> parseVoiceCallTurns(entry.conversation?.get("turns") as? JsonArray, entry.id)
        }
        val entryIdFallback = entry.id.removePrefix("voice-call-").takeIf { it.isNotBlank() } ?: entry.id
        val callId = callObj?.callId?.takeIf { it.isNotBlank() }
            ?: callObj?.id?.takeIf { it.isNotBlank() }
            ?: src?.get("callId")?.str?.takeIf { it.isNotBlank() }
            ?: entry.callId?.takeIf { it.isNotBlank() }
            ?: entryIdFallback
        val rawEndedAt = callObj?.endedAtMs?.takeIf { it > 0L }
            ?: src?.get("endedAtMs")?.longVal?.takeIf { it > 0L }
            ?: entry.endedAtMs?.takeIf { it > 0L }
            ?: entry.effectiveTimestampMs
        val rawStartedAt = callObj?.startedAtMs?.takeIf { it > 0L }
            ?: src?.get("startedAtMs")?.longVal?.takeIf { it > 0L }
            ?: entry.startedAtMs?.takeIf { it > 0L }
        val rawDurationMs = callObj?.durationMs?.takeIf { it > 0L }
            ?: src?.get("durationMs")?.longVal?.takeIf { it > 0L }
            ?: entry.durationMs?.takeIf { it > 0L }
        val durationMs = rawDurationMs
            ?: if (rawStartedAt != null && rawEndedAt > rawStartedAt) rawEndedAt - rawStartedAt else 0L
        val startedAt = rawStartedAt
            ?: if (durationMs > 0L) (rawEndedAt - durationMs).coerceAtLeast(0L) else rawEndedAt
        val endedAt = rawEndedAt
        val ending = callObj?.ending ?: src?.get("ending")?.str ?: entry.ending
        val turnCount = callObj?.turnCount ?: src?.get("turnCount")?.longVal?.toInt()
        val summary = callObj?.description?.takeIf { it.isNotBlank() }
            ?: callObj?.summary?.takeIf { it.isNotBlank() }
            ?: src?.get("description")?.str?.takeIf { it.isNotBlank() }
            ?: src?.get("summary")?.str?.takeIf { it.isNotBlank() }
            ?: entry.summary?.takeIf { it.isNotBlank() }
            ?: entry.content?.takeIf { it.isNotBlank() }
            ?: turns.firstOrNull { it.text.isNotBlank() }?.text
        return NormalizedChatItem.VoiceCallReceipt(
            entryId = entry.id,
            seq = entry.seq,
            timestampMs = entry.effectiveTimestampMs,
            callId = callId,
            durationMs = durationMs,
            startedAtMs = startedAt,
            endedAtMs = endedAt,
            ending = ending,
            summary = summary,
            turns = turns,
            turnCount = turnCount
        )
    }

    internal fun normalizeRichCard(
        entry: TranscriptEntry,
        msg: JsonObject?
    ): NormalizedChatItem.RichCard {
        val cardObj = entry.card ?: (msg?.get("card") as? JsonObject) ?: msg
        val cardType = entry.cardType?.takeIf { it.isNotBlank() }
            ?: cardObj?.get("cardType")?.str?.takeIf { it.isNotBlank() }
            ?: msg?.get("cardType")?.str?.takeIf { it.isNotBlank() }
            ?: "mcp-app"
        val title = entry.title?.takeIf { it.isNotBlank() }
            ?: cardObj?.get("title")?.str?.takeIf { it.isNotBlank() }
            ?: msg?.get("title")?.str?.takeIf { it.isNotBlank() }
        val subtitle = entry.subtitle?.takeIf { it.isNotBlank() }
            ?: cardObj?.get("subtitle")?.str?.takeIf { it.isNotBlank() }
            ?: msg?.get("subtitle")?.str?.takeIf { it.isNotBlank() }
        val summary = entry.summary?.takeIf { it.isNotBlank() }
            ?: cardObj?.get("summary")?.str?.takeIf { it.isNotBlank() }
            ?: msg?.get("summary")?.str?.takeIf { it.isNotBlank() }
        val data = entry.data
            ?: (cardObj?.get("data") as? JsonObject)
            ?: (msg?.get("data") as? JsonObject)
            ?: JsonObject(emptyMap())
        return NormalizedChatItem.RichCard(
            entryId = entry.id,
            seq = entry.seq,
            timestampMs = entry.effectiveTimestampMs,
            cardType = cardType,
            title = title,
            subtitle = subtitle,
            summary = summary,
            data = data
        )
    }

    private fun extractApprovalStateObject(msg: JsonObject?, type: String): JsonObject? {
        if (msg == null) return null
        return when (type) {
            "local-tool-permission", "connector-grant" -> msg["ask"] as? JsonObject
            "x-money-challenge" -> msg["challenge"] as? JsonObject
            "credential-request" -> msg["credentialRequest"] as? JsonObject
            else -> msg["approval"] as? JsonObject
        }
    }

    private fun normalizeApprovalFromWire(
        entry: TranscriptEntry,
        msg: JsonObject?,
        msgType: String,
        nowMs: Long
    ): NormalizedChatItem.ApprovalCard {
        val stateObj = extractApprovalStateObject(msg, msgType)
        val rawStatus = when {
            msgType == "credential-request" && entry.credentialResolution != null -> "approved"
            else -> stateObj?.get("status")?.str ?: "pending"
        }
        val expiresAt = stateObj?.get("expiresAtMs")?.longVal ?: stateObj?.get("expiresAt")?.longVal
        val finalStatus = if (rawStatus == "pending" && expiresAt != null && expiresAt > 0L && nowMs >= expiresAt) {
            "expired"
        } else {
            rawStatus
        }
        val reqId = stateObj?.get("requestId")?.str?.takeIf { it.isNotBlank() }
            ?: msg?.get("requestId")?.str?.takeIf { it.isNotBlank() }
            ?: entry.requestId?.takeIf { it.isNotBlank() }
            ?: entry.id
        val title = stateObj?.get("title")?.str?.takeIf { it.isNotBlank() }
            ?: stateObj?.get("summary")?.str?.takeIf { it.isNotBlank() }
            ?: msg?.get("title")?.str?.takeIf { it.isNotBlank() }
            ?: msg?.get("content")?.str?.takeIf { it.isNotBlank() }
            ?: stateObj?.get("toolName")?.str?.takeIf { it.isNotBlank() }
            ?: msgType
        val subtitle = stateObj?.get("subtitle")?.str
            ?: stateObj?.get("reason")?.str
            ?: msg?.get("subtitle")?.str
        val detail = stateObj?.get("command")?.str
            ?: stateObj?.get("detail")?.str
            ?: stateObj?.get("tool")?.str
            ?: msg?.get("detail")?.str
        val toolName = stateObj?.get("tool")?.str ?: stateObj?.get("toolName")?.str ?: msg?.get("tool")?.str
        val command = stateObj?.get("command")?.str ?: msg?.get("command")?.str
        val path = stateObj?.get("path")?.str ?: stateObj?.get("filePath")?.str ?: msg?.get("path")?.str
        val host = stateObj?.get("host")?.str ?: msg?.get("host")?.str
        val domain = stateObj?.get("domain")?.str ?: stateObj?.get("origin")?.str ?: msg?.get("domain")?.str
        val url = stateObj?.get("url")?.str ?: msg?.get("url")?.str
        val connectorName = stateObj?.get("connectorName")?.str ?: stateObj?.get("connector")?.str ?: msg?.get("connectorName")?.str
        val reason = stateObj?.get("reason")?.str ?: msg?.get("reason")?.str
        val cautionText = stateObj?.get("caution")?.str ?: stateObj?.get("warning")?.str ?: msg?.get("caution")?.str
        val secretPrompt = stateObj?.get("prompt")?.str ?: stateObj?.get("label")?.str ?: msg?.get("prompt")?.str
        val secretFieldLabel = stateObj?.get("fieldLabel")?.str ?: stateObj?.get("key")?.str
        val resolvedDecision = stateObj?.get("decision")?.str ?: stateObj?.get("resolution")?.str
        val rulePreview = stateObj?.get("rulePreview")?.str
            ?: stateObj?.get("rule")?.str
            ?: msg?.get("rulePreview")?.str
            ?: toolName?.takeIf { it.isNotBlank() }
        val sourceObj = (stateObj?.get("source") as? JsonObject) ?: (msg?.get("source") as? JsonObject)
        val source = sourceObj?.get("kind")?.str?.takeIf { it.isNotBlank() }?.let { kind ->
            ApprovalSource(
                kind = kind,
                subagentId = sourceObj["subagentId"]?.str?.takeIf { it.isNotBlank() },
                subagentType = sourceObj["subagentType"]?.str?.takeIf { it.isNotBlank() },
                workerName = sourceObj["workerName"]?.str?.takeIf { it.isNotBlank() },
                taskSummary = sourceObj["taskSummary"]?.str?.takeIf { it.isNotBlank() }
            )
        }
        return NormalizedChatItem.ApprovalCard(
            entryId = entry.id,
            seq = entry.seq,
            timestampMs = entry.effectiveTimestampMs,
            approvalType = msgType,
            status = finalStatus,
            title = title,
            subtitle = subtitle,
            detail = detail,
            expiresAtMs = expiresAt,
            actions = defaultApprovalActions(),
            toolName = toolName,
            command = command,
            path = path,
            host = host,
            domain = domain,
            url = url,
            connectorName = connectorName,
            reason = reason,
            cautionText = cautionText,
            secretPrompt = secretPrompt,
            secretFieldLabel = secretFieldLabel,
            isCredentialRequest = msgType == "credential-request",
            resolvedDecision = resolvedDecision,
            rulePreview = rulePreview,
            requestId = reqId,
            source = source
        )
    }

    /**
     * Checks whether the loaded transcript window reaches back to [lastViewedAtMs] so we only
     * place a `NEW` unread divider when the read/unread boundary actually lies within loaded entries.
     */
    fun windowReachesBoundary(
        entries: List<TranscriptEntry>,
        nextBeforeSeq: Long?,
        lastViewedAtMs: Long
    ): Boolean {
        if (lastViewedAtMs <= 0L) return false
        if (nextBeforeSeq == null) return true
        return entries.any { it.effectiveTimestampMs in 1L..lastViewedAtMs }
    }

    fun filterAgentExchangeEntries(
        entries: List<TranscriptEntry>,
        selfAgentId: String,
        peerAgentId: String,
        peerName: String = "",
        fromPeerPerspective: Boolean = false
    ): List<TranscriptEntry> {
        val matchId = if (fromPeerPerspective) selfAgentId else peerAgentId
        if (matchId.isBlank() && (fromPeerPerspective || peerName.isBlank())) return emptyList()
        val allowedKinds = setOf("message", "agent-message", "send-message")
        val dedup = LinkedHashMap<String, TranscriptEntry>()
        val noId = mutableListOf<TranscriptEntry>()
        for (entry in entries) {
            if (entry.kind !in allowedKinds) continue
            val (fromRef, fromName) = parseAgentRef(entry.fromAgent ?: entry.message?.get("fromAgent"))
            val msgToRefPair = parseAgentRef(entry.message?.get("toAgent"))
            val toRef = entry.toAgent ?: msgToRefPair.first
            val toName = entry.toAgent?.name?.takeIf { it.isNotBlank() } ?: msgToRefPair.second
            if (fromRef == null && toRef == null) continue

            val matchesId = matchId.isNotBlank() && (fromRef?.id == matchId || toRef?.id == matchId)
            val matchesName = !fromPeerPerspective && peerName.isNotBlank() && (
                fromName?.equals(peerName, ignoreCase = true) == true ||
                    toName?.equals(peerName, ignoreCase = true) == true
                )
            if (!matchesId && !matchesName) continue

            if (entry.id.isNotBlank()) {
                dedup[entry.id] = entry
            } else {
                noId.add(entry)
            }
        }
        return (dedup.values + noId).sortedWith(
            compareBy<TranscriptEntry>(
                { if (it.seq > 0L) it.seq else Long.MAX_VALUE },
                { it.effectiveTimestampMs }
            )
        )
    }

    fun normalizeExchangeEntryFromPeerPerspective(
        entry: TranscriptEntry,
        selfAgentId: String,
        peerAgentId: String,
        peerName: String = ""
    ): TranscriptEntry {
        val (fromRef, _) = parseAgentRef(entry.fromAgent ?: entry.message?.get("fromAgent"))
        val cleanPeerName = peerName.trim().takeIf { it.isNotBlank() }
        return if (selfAgentId.isNotBlank() && fromRef?.id == selfAgentId) {
            // In peer's transcript, self -> peer means self sent this message to peer
            entry.copy(
                fromAgent = null,
                toAgent = EntryAgentRef(kind = "agent", id = peerAgentId, name = cleanPeerName)
            )
        } else {
            // Otherwise peer sent this message to self
            entry.copy(
                fromAgent = buildJsonObject {
                    put("kind", "agent")
                    put("id", peerAgentId)
                    if (cleanPeerName != null) put("name", cleanPeerName)
                },
                toAgent = null
            )
        }
    }

    fun extractAgentExchangeMessages(
        entries: List<TranscriptEntry>,
        selfAgentId: String,
        selfAgentName: String,
        peerAgentId: String,
        peerName: String,
        allAgents: List<AgentSummary> = emptyList()
    ): List<AgentExchangeMessage> {
        val resolvedPeerDisplay = allAgents.find { it.id == peerAgentId }?.name?.takeIf { it.isNotBlank() }
            ?: peerName.takeIf { it.isNotBlank() }
            ?: peerAgentId
        val resolvedSelfDisplay = allAgents.find { it.id == selfAgentId }?.name?.takeIf { it.isNotBlank() }
            ?: selfAgentName.takeIf { it.isNotBlank() }
            ?: selfAgentId
        val out = mutableListOf<AgentExchangeMessage>()
        entries.forEachIndexed { idx, entry ->
            val richElem = entry.richText
                ?: entry.richTextSnake
                ?: entry.message?.get("richText")
                ?: entry.message?.get("rich_text")
            val plainContent = entry.content
                ?: extractTextFromJsonElement(entry.message?.get("content"))
                ?: extractTextFromJsonElement(entry.message?.get("text"))
                ?: entry.text
            val content = resolveEntryContent(plainContent, richElem).trim()
            if (content.isEmpty()) return@forEachIndexed

            val (fromRef, fromName) = parseAgentRef(entry.fromAgent ?: entry.message?.get("fromAgent"))
            val msgToRefPair = parseAgentRef(entry.message?.get("toAgent"))
            val toRef = entry.toAgent ?: msgToRefPair.first

            val isFromPeer = when {
                fromRef?.id == peerAgentId -> true
                toRef?.id == peerAgentId || fromRef?.id == selfAgentId -> false
                entry.author?.id == peerAgentId -> true
                entry.author?.id == selfAgentId -> false
                else -> (peerName.isNotBlank() && (
                    fromName?.equals(peerName, ignoreCase = true) == true ||
                        entry.senderName?.equals(peerName, ignoreCase = true) == true
                    ))
            }

            val senderId = if (isFromPeer) peerAgentId else selfAgentId
            val senderName = if (isFromPeer) {
                resolvedPeerDisplay.ifBlank { fromName ?: peerAgentId }
            } else {
                resolvedSelfDisplay
            }
            out.add(
                AgentExchangeMessage(
                    id = entry.id.ifBlank { "ex_$idx" },
                    senderId = senderId,
                    senderName = senderName,
                    isFromPeer = isFromPeer,
                    content = content,
                    timestampMs = entry.effectiveTimestampMs
                )
            )
        }
        return out
    }

    internal fun parseAgentRef(elem: JsonElement?): Pair<EntryAgentRef?, String?> {
        if (elem == null) return null to null
        return when (elem) {
            is JsonPrimitive -> {
                val id = elem.content.trim()
                if (id.isBlank()) {
                    null to null
                } else {
                    val kind = if (id.equals("user", ignoreCase = true)) "user" else "agent"
                    EntryAgentRef(kind = kind, id = id) to null
                }
            }
            is JsonObject -> {
                val id = elem["id"]?.str?.trim()
                    ?: elem["agentId"]?.str?.trim()
                    ?: ""
                val kind = elem["kind"]?.str?.trim()
                val name = elem["name"]?.str?.trim()?.takeIf { it.isNotBlank() }
                    ?: elem["displayName"]?.str?.trim()?.takeIf { it.isNotBlank() }
                if (id.isBlank() && name == null) null to null
                else EntryAgentRef(kind = kind ?: "agent", id = id.ifBlank { name.orEmpty() }, name = name) to name
            }
            else -> null to null
        }
    }

    /**
     * Drops internal outbound routing entries targeting non-agent destinations (e.g. `user`, `system`)
     * when no `fromAgent` is attached, matching the original APK transcript filter.
     */
    internal fun shouldDropHiddenOutboundBubble(bubble: NormalizedChatItem.MessageBubble): Boolean {
        val toRef = bubble.toAgent ?: return false
        if (bubble.fromAgent != null) return false
        val k = toRef.kind.orEmpty().lowercase()
        return k != "agent" && k != "cloud-agent" && k.isNotBlank()
    }

    /**
     * Resolves whether a message bubble belongs to a visible inter-bot exchange (`fromAgent` or `toAgent`
     * referencing an agent/cloud-agent), regardless of whether `isUser` is true (Legacy Host often sets
     * `role="user"` on inbound inter-bot messages).
     * Returns `Triple(isFromPeer, peerRef, explicitName)` or `null`.
     */
    internal fun resolveVisiblePeerComm(
        bubble: NormalizedChatItem.MessageBubble
    ): Triple<Boolean, EntryAgentRef, String?>? {
        val fromRef = bubble.fromAgent
        if (fromRef != null && fromRef.id.isNotBlank() && !fromRef.id.equals("user", ignoreCase = true)) {
            val k = fromRef.kind.orEmpty().lowercase()
            if (k.isBlank() || k == "agent" || k == "cloud-agent") {
                return Triple(true, fromRef, bubble.fromAgentName)
            }
        }
        val toRef = bubble.toAgent
        if (toRef != null && toRef.id.isNotBlank() && !toRef.id.equals("user", ignoreCase = true)) {
            val k = toRef.kind.orEmpty().lowercase()
            if (k.isBlank() || k == "agent" || k == "cloud-agent") {
                return Triple(false, toRef, toRef.name)
            }
        }
        return null
    }

    private fun parseOptionSpecs(arr: JsonArray?, idPrefix: String): List<FormOptionSpec> {
        if (arr == null) return emptyList()
        return arr.mapIndexedNotNull { idx, elem ->
            when (elem) {
                is JsonPrimitive -> {
                    val s = elem.content
                    FormOptionSpec(id = "$idPrefix-$idx-$s", label = s, value = s, description = null)
                }
                is JsonObject -> {
                    val label = elem["label"]?.str ?: elem["title"]?.str ?: elem["value"]?.str ?: elem["id"]?.str ?: return@mapIndexedNotNull null
                    val value = elem["value"]?.str ?: elem["id"]?.str ?: label
                    val desc = elem["description"]?.str?.takeIf { it.isNotBlank() }
                        ?: elem["subtitle"]?.str?.takeIf { it.isNotBlank() }
                        ?: elem["helpText"]?.str?.takeIf { it.isNotBlank() }
                    val optId = elem["id"]?.str ?: "$idPrefix-$idx-$value"
                    FormOptionSpec(id = optId, label = label, value = value, description = desc)
                }
                else -> null
            }
        }
    }

    private fun parseStepSpecs(arr: JsonArray?): List<FormStepSpec> {
        if (arr == null || arr.isEmpty()) return emptyList()
        return arr.mapIndexedNotNull { sIdx, elem ->
            val obj = elem as? JsonObject ?: return@mapIndexedNotNull null
            val prompt = obj["prompt"]?.str ?: obj["title"]?.str ?: obj["question"]?.str ?: ""
            val opts = parseOptionSpecs(obj["options"] as? JsonArray, "s$sIdx")
            val multi = obj["multiSelect"]?.boolVal == true
            val allowCustom = obj["allowCustom"]?.boolVal == true
            val help = obj["helpText"]?.str?.takeIf { it.isNotBlank() }
                ?: obj["description"]?.str?.takeIf { it.isNotBlank() }
            FormStepSpec(
                prompt = prompt,
                options = opts,
                multiSelect = multi,
                allowCustom = allowCustom,
                helpText = help
            )
        }
    }

    private fun normalizeFormFromWire(
        entry: TranscriptEntry,
        msg: JsonObject?,
        msgType: String
    ): NormalizedChatItem.FormCard {
        val isUserForm = msgType == "user-form"
        val container = if (isUserForm) {
            msg?.get("form") as? JsonObject ?: msg
        } else {
            msg?.get("widget") as? JsonObject ?: msg
        }
        val title = container?.get("title")?.str?.takeIf { it.isNotBlank() }
            ?: msg?.get("title")?.str?.takeIf { it.isNotBlank() }
            ?: entry.title?.takeIf { it.isNotBlank() }
        val prompt = container?.get("prompt")?.str?.takeIf { it.isNotBlank() }
            ?: entry.prompt?.takeIf { it.isNotBlank() }
            ?: title
            ?: msg?.get("content")?.str
            ?: ""
        val helpText = container?.get("helpText")?.str?.takeIf { it.isNotBlank() }
            ?: container?.get("description")?.str?.takeIf { it.isNotBlank() }
            ?: msg?.get("helpText")?.str?.takeIf { it.isNotBlank() }
            ?: entry.subtitle?.takeIf { it.isNotBlank() }
        val multiSelect = container?.get("multiSelect")?.boolVal
            ?: msg?.get("multiSelect")?.boolVal
            ?: false
        val allowCustom = container?.get("allowCustom")?.boolVal
            ?: msg?.get("allowCustom")?.boolVal
            ?: false
        val optionItems = parseOptionSpecs(container?.get("options") as? JsonArray, entry.id)
        val steps = parseStepSpecs(container?.get("steps") as? JsonArray)
        val fields = (container?.get("fields") as? JsonArray)?.mapNotNull { elem ->
            val obj = elem as? JsonObject ?: return@mapNotNull null
            val fid = obj["id"]?.str ?: obj["name"]?.str ?: return@mapNotNull null
            val label = obj["label"]?.str ?: fid
            val type = obj["type"]?.str ?: "text"
            val opts = (obj["options"] as? JsonArray)?.mapNotNull { o ->
                when (o) {
                    is JsonPrimitive -> o.content
                    is JsonObject -> o["label"]?.str ?: o["value"]?.str
                    else -> null
                }
            } ?: emptyList()
            val req = obj["required"]?.boolVal == true
            val placeholder = obj["placeholder"]?.str?.takeIf { it.isNotBlank() }
            val defaultVal = obj["defaultValue"]?.str
            val minVal = obj["min"]?.str?.toFloatOrNull() ?: obj["min"]?.intVal?.toFloat()
            val maxVal = obj["max"]?.str?.toFloatOrNull() ?: obj["max"]?.intVal?.toFloat()
            val stepVal = obj["step"]?.str?.toFloatOrNull() ?: obj["step"]?.intVal?.toFloat()
            FormFieldSpec(
                id = fid,
                label = label,
                type = type,
                options = opts,
                required = req,
                placeholder = placeholder,
                defaultValue = defaultVal,
                minValue = minVal,
                maxValue = maxVal,
                stepValue = stepVal
            )
        } ?: emptyList()

        val formResStatus = when (val fr = entry.formResolution) {
            is JsonObject -> fr["status"]?.str?.lowercase()
            is JsonPrimitive -> fr.content.lowercase()
            else -> null
        }
        val dismissed = entry.widgetDismissed == true ||
            formResStatus in setOf("dismissed", "skipped", "cancelled") ||
            msg?.get("widgetDismissed")?.boolVal == true ||
            msg?.get("dismissed")?.boolVal == true ||
            container?.get("dismissed")?.boolVal == true
        val resolved = if (isUserForm) {
            dismissed || entry.formResolution != null || entry.resolved == true
        } else {
            entry.respondedValue != null || dismissed || entry.resolved == true
        }
        val summary = when {
            dismissed -> "Dismissed"
            isUserForm -> entry.formResolution?.let { elem ->
                (elem as? JsonPrimitive)?.content ?: elem.toString()
            }
            entry.respondedValue != null -> entry.respondedValue.str ?: entry.respondedValue.toString()
            else -> null
        }
        return NormalizedChatItem.FormCard(
            entryId = entry.id,
            seq = entry.seq,
            timestampMs = entry.effectiveTimestampMs,
            formType = if (isUserForm) "user-form" else "widget",
            prompt = prompt,
            options = optionItems.map { it.label },
            fields = fields,
            resolved = resolved,
            resolvedSummary = summary,
            title = title,
            helpText = helpText,
            multiSelect = multiSelect,
            allowCustom = allowCustom,
            optionItems = optionItems,
            steps = steps,
            dismissed = dismissed,
            privacyNote = container?.get("privacyNote")?.str?.takeIf { it.isNotBlank() }
                ?: msg?.get("privacyNote")?.str?.takeIf { it.isNotBlank() }
        )
    }

    private fun defaultApprovalActions(): List<ApprovalAction> = listOf(
        ApprovalAction("deny", "拒绝", "Deny"),
        ApprovalAction("allow-once", "允许一次", "Allow once"),
        ApprovalAction("always", "始终允许", "Always allow")
    )

    private fun prettyElement(elem: JsonElement?): String {
        if (elem == null) return ""
        return when (elem) {
            is JsonPrimitive -> elem.content
            else -> elem.toString()
        }
    }

    private fun normalizeRoutineSuggestion(
        entry: TranscriptEntry,
        msg: JsonObject?
    ): NormalizedChatItem.RoutineSuggestionCard {
        val container = (msg?.get("suggestion") as? JsonObject) ?: (msg?.get("routine") as? JsonObject) ?: msg
        val title = container?.get("title")?.str
            ?: container?.get("name")?.str
            ?: entry.title
            ?: entry.name
            ?: "Routine suggestion"
        val desc = container?.get("description")?.str
            ?: container?.get("summary")?.str
            ?: entry.subtitle
            ?: entry.summary
        val cron = container?.get("cron")?.str ?: ""
        val prompt = container?.get("prompt")?.str ?: entry.prompt ?: entry.content ?: ""
        val accepted = container?.get("accepted")?.boolVal == true || entry.resolved == true
        val dismissed = container?.get("dismissed")?.boolVal == true || entry.widgetDismissed == true
        return NormalizedChatItem.RoutineSuggestionCard(
            entryId = entry.id,
            seq = entry.seq,
            timestampMs = entry.effectiveTimestampMs,
            title = title,
            description = desc,
            cron = cron,
            prompt = prompt,
            accepted = accepted,
            dismissed = dismissed
        )
    }

    private fun extractTextFromJsonElement(elem: JsonElement?): String? {
        return dev.rokbot.app.data.remote.HostEventDecoder.extractTextFromJsonElement(elem)
    }

    private fun resolveEntryContent(rawContent: String?, richText: JsonElement?): String {
        val plain = rawContent.orEmpty()
        if (richText == null) return plain
        val converted = prosemirrorRichTextToMarkdown(richText)
        return when {
            plain.isBlank() && !converted.isNullOrBlank() -> converted
            !converted.isNullOrBlank() && richTextContainsStructuredOrMentions(richText) && plain.none { it == '@' || it == '[' || it == '*' || it == '`' } -> converted
            else -> plain
        }
    }

    private fun richTextContainsStructuredOrMentions(elem: JsonElement): Boolean {
        return when (elem) {
            is JsonObject -> {
                val t = elem["type"]?.str
                if (t == "mention" || t == "codeBlock" || t == "bulletList" || t == "orderedList" || t == "blockquote" || t == "heading") return true
                val marks = elem["marks"] as? JsonArray
                if (marks != null && marks.isNotEmpty()) return true
                val children = elem["content"] as? JsonArray
                children?.any { richTextContainsStructuredOrMentions(it) } == true
            }
            is JsonArray -> elem.any { richTextContainsStructuredOrMentions(it) }
            else -> false
        }
    }

    /**
     * Converts ProseMirror / TipTap `richText` JSON blocks (`doc`, `paragraph`, `heading`, `bulletList`,
     * `orderedList`, `blockquote`, `codeBlock`, `mention`, `hardBreak`, `text` + marks) into clean Markdown.
     */
    fun prosemirrorRichTextToMarkdown(elem: JsonElement?): String? {
        if (elem == null) return null
        if (elem is JsonPrimitive) return elem.contentOrNullCompat()
        val obj = elem as? JsonObject ?: return null

        fun renderInline(nodes: JsonArray?): String {
            if (nodes == null) return ""
            val sb = StringBuilder()
            for (child in nodes) {
                val c = child as? JsonObject ?: continue
                when (c["type"]?.str) {
                    "text" -> {
                        var text = c["text"]?.str.orEmpty()
                        val marks = c["marks"] as? JsonArray
                        if (marks != null) {
                            for (m in marks) {
                                val mo = m as? JsonObject ?: continue
                                when (mo["type"]?.str) {
                                    "bold", "strong" -> text = "**$text**"
                                    "italic", "em" -> text = "*$text*"
                                    "code" -> text = "`$text`"
                                    "strike", "s" -> text = "~~$text~~"
                                    "link" -> {
                                        val href = (mo["attrs"] as? JsonObject)?.get("href")?.str
                                        if (!href.isNullOrBlank()) text = "[$text]($href)"
                                    }
                                }
                            }
                        }
                        sb.append(text)
                    }
                    "mention" -> {
                        val attrs = c["attrs"] as? JsonObject
                        val label = attrs?.get("label")?.str?.takeIf { it.isNotBlank() }
                            ?: attrs?.get("name")?.str?.takeIf { it.isNotBlank() }
                            ?: attrs?.get("id")?.str.orEmpty()
                        if (label.isNotBlank()) {
                            sb.append(if (label.startsWith("@")) label else "@$label")
                        }
                    }
                    "hardBreak" -> sb.append('\n')
                    else -> {
                        val sub = c["content"] as? JsonArray
                        if (sub != null) sb.append(renderInline(sub))
                    }
                }
            }
            return sb.toString()
        }

        fun renderBlock(node: JsonObject, indent: String = ""): String {
            val type = node["type"]?.str.orEmpty()
            val content = node["content"] as? JsonArray
            return when (type) {
                "doc" -> {
                    content?.mapNotNull { (it as? JsonObject)?.let { ch -> renderBlock(ch, indent) } }
                        ?.filter { it.isNotBlank() }
                        ?.joinToString("\n\n")
                        .orEmpty()
                }
                "paragraph" -> renderInline(content)
                "heading" -> {
                    val lvl = ((node["attrs"] as? JsonObject)?.get("level")?.intVal ?: 1).coerceIn(1, 6)
                    "${"#".repeat(lvl)} ${renderInline(content)}"
                }
                "bulletList" -> {
                    content?.mapNotNull { item ->
                        val itemObj = item as? JsonObject ?: return@mapNotNull null
                        val inner = renderBlock(itemObj, "$indent  ").trimEnd()
                        if (inner.isBlank()) null else "$indent- ${inner.removePrefix("$indent  ")}"
                    }?.joinToString("\n").orEmpty()
                }
                "orderedList" -> {
                    var idx = (node["attrs"] as? JsonObject)?.get("start")?.intVal ?: 1
                    content?.mapNotNull { item ->
                        val itemObj = item as? JsonObject ?: return@mapNotNull null
                        val inner = renderBlock(itemObj, "$indent  ").trimEnd()
                        if (inner.isBlank()) null else "$indent${idx++}. ${inner.removePrefix("$indent  ")}"
                    }?.joinToString("\n").orEmpty()
                }
                "listItem" -> {
                    content?.mapNotNull { (it as? JsonObject)?.let { ch -> renderBlock(ch, indent) } }
                        ?.filter { it.isNotBlank() }
                        ?.joinToString("\n")
                        .orEmpty()
                }
                "blockquote" -> {
                    val inner = content?.mapNotNull { (it as? JsonObject)?.let { ch -> renderBlock(ch, "") } }
                        ?.filter { it.isNotBlank() }
                        ?.joinToString("\n")
                        .orEmpty()
                    inner.lines().joinToString("\n") { "> $it" }
                }
                "codeBlock" -> {
                    val lang = (node["attrs"] as? JsonObject)?.get("language")?.str.orEmpty()
                    val code = renderInline(content)
                    "```$lang\n$code\n```"
                }
                "horizontalRule" -> "---"
                else -> renderInline(content)
            }
        }

        val rendered = renderBlock(obj).trim()
        return rendered.takeIf { it.isNotEmpty() }
    }

    /**
     * Reuses previous [NormalizedChatItem] instances by `key` whenever structurally equal so
     * Compose keeps `===` identity and skips unchanged historical rows during streaming updates.
     */
    internal fun reuseUnchangedItems(
        previous: List<NormalizedChatItem>,
        next: List<NormalizedChatItem>
    ): List<NormalizedChatItem> {
        if (previous.isEmpty() || next.isEmpty()) return next
        val byKey = HashMap<String, NormalizedChatItem>(previous.size * 2)
        for (item in previous) {
            byKey[item.key] = item
        }
        var reusedCount = 0
        var anyChanged = previous.size != next.size
        val result = ArrayList<NormalizedChatItem>(next.size)
        for (idx in next.indices) {
            val item = next[idx]
            val prev = byKey[item.key]
            val chosen = if (prev != null && prev == item) {
                reusedCount++
                prev
            } else {
                anyChanged = true
                item
            }
            if (!anyChanged && (idx >= previous.size || previous[idx] !== chosen)) {
                anyChanged = true
            }
            result.add(chosen)
        }
        return if (!anyChanged && reusedCount == previous.size) previous else result
    }

    private fun JsonPrimitive.contentOrNullCompat(): String? = if (isString) content else toString()

    /**
     * Extracts generated CUA / browser screenshot image attachments from a [NormalizedChatItem.ToolGroup]
     * so suppressed tool pills still surface clean visual media in the transcript.
     */
    fun extractCuaScreenshots(toolGroup: NormalizedChatItem.ToolGroup): List<AttachmentRef> {
        val seen = LinkedHashSet<String>()
        val out = mutableListOf<AttachmentRef>()
        for (tc in toolGroup.items) {
            val lowerName = tc.name.lowercase()
            if (
                lowerName in setOf(
                    "box_exec",
                    "box_gui_action",
                    "box_write_file",
                    "box_read_file",
                    "box_list_files",
                    "box_mkdir",
                    "box_screenshot",
                    "send_file",
                    "box_send_file",
                    "generate_demo_image"
                )
            ) {
                continue
            }
            val outputOnly = tc.outputJson.orEmpty()
            if (outputOnly.isBlank()) continue
            for (m in CUA_DATA_URL_REGEX.findAll(outputOnly)) {
                val url = m.groupValues[1]
                if (seen.add(url)) {
                    out.add(AttachmentRef(kind = "image", dataUrl = url, fileName = "screenshot.png", mimeType = "image/png"))
                }
            }
            val isExplicitScreenshotTool =
                lowerName.contains("screenshot") ||
                    lowerName.contains("cua") ||
                    lowerName == "computer_observe" ||
                    lowerName == "computer_zoom" ||
                    lowerName == "computer_act"
            for (m in CUA_IMAGE_PATH_REGEX.findAll(outputOnly)) {
                val path = m.groupValues[1]
                if (!path.startsWith("/data/agents/") && !isExplicitScreenshotTool) continue
                if (path.startsWith("/127.0.0.1:") || path.startsWith("/localhost:")) continue
                if (seen.add(path)) {
                    val name = path.substringAfterLast('/').ifBlank { "screenshot.png" }
                    val mime = when {
                        name.endsWith(".jpg", true) || name.endsWith(".jpeg", true) -> "image/jpeg"
                        name.endsWith(".webp", true) -> "image/webp"
                        else -> "image/png"
                    }
                    out.add(AttachmentRef(kind = "image", path = path, fileName = name, mimeType = mime))
                }
            }
        }
        return out
    }
}
