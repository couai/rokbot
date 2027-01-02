package dev.rokbot.app.data.model

import androidx.compose.runtime.Immutable
import kotlinx.serialization.KSerializer
import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.descriptors.PrimitiveKind
import kotlinx.serialization.descriptors.PrimitiveSerialDescriptor
import kotlinx.serialization.descriptors.SerialDescriptor
import kotlinx.serialization.encoding.Decoder
import kotlinx.serialization.encoding.Encoder
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonDecoder
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.floatOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull

/**
 * Decodes booleans tolerantly so legacy/original Host fields such as
 * `"userTimeZoneOverride": ""` or `"1"` never fail [HostSettings] deserialization.
 */
object FlexibleStringSerializer : KSerializer<String?> {
    override val descriptor: SerialDescriptor =
        PrimitiveSerialDescriptor("FlexibleString", PrimitiveKind.STRING)

    override fun deserialize(decoder: Decoder): String? {
        val jsonDecoder = decoder as? JsonDecoder ?: return decoder.decodeString()
            .trim()
            .takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) }
        val element = jsonDecoder.decodeJsonElement()
        if (element is JsonNull) return null
        val primitive = element as? JsonPrimitive ?: return null
        val raw = primitive.content.trim()
        return raw.takeIf { it.isNotEmpty() && !it.equals("null", ignoreCase = true) }
    }

    override fun serialize(encoder: Encoder, value: String?) {
        if (value == null) encoder.encodeNull() else encoder.encodeString(value)
    }
}

object LenientBooleanSerializer : KSerializer<Boolean> {
    override val descriptor: SerialDescriptor =
        PrimitiveSerialDescriptor("LenientBoolean", PrimitiveKind.BOOLEAN)

    override fun deserialize(decoder: Decoder): Boolean {
        val jsonDecoder = decoder as? JsonDecoder ?: return decoder.decodeBoolean()
        val element = jsonDecoder.decodeJsonElement()
        if (element is JsonNull) return false
        val primitive = element as? JsonPrimitive ?: return false
        if (primitive.isString) {
            return when (primitive.content.trim().lowercase()) {
                "", "false", "0", "no", "off", "null" -> false
                else -> true
            }
        }
        return primitive.booleanOrNull ?: (primitive.longOrNull?.let { it != 0L } ?: false)
    }

    override fun serialize(encoder: Encoder, value: Boolean) {
        encoder.encodeBoolean(value)
    }
}

@Serializable
data class HealthResponse(
    val ok: Boolean = false,
    val initialized: Boolean = true
)

@Serializable
data class AccountUserInfo(
    val id: String = "",
    val username: String = "",
    val displayName: String = "",
    val role: String = "member"
)

@Serializable
data class TailcatClientSummary(
    val enabled: Boolean = false,
    val link: String? = null,
    val state: String? = null,
    val external: Boolean = false
)

@Serializable
data class ConnectStatusResponse(
    val deviceId: String = "",
    val deviceName: String = "",
    val platform: String = "android",
    val connected: Boolean = true,
    val needsModel: Boolean = false,
    val brand: String = "RokBot",
    val lastSeenAt: Long = 0L,
    val hostName: String? = null,
    val user: AccountUserInfo? = null,
    val tailcat: TailcatClientSummary? = null
)

@Serializable
data class LastEntryKindCount(
    val kind: String = "file",
    val count: Int = 1
)

@Serializable
data class LastEntry(
    val kind: String = "text",
    val text: String? = null,
    val count: Int? = null,
    val kinds: List<LastEntryKindCount> = emptyList()
)

@Serializable
data class PendingAction(
    val kind: String = "",
    val since: Long = 0L,
    val entryId: String? = null
)

@Serializable
data class ActiveProgressLiveStep(
    val stepIndex: Int = 0,
    val toolName: String? = null,
    val detail: String? = null,
    val startedAtMs: Long = 0L
)

@Serializable
data class ActiveProgressWorkerPreview(
    val id: String = "",
    val title: String? = null,
    val activity: String? = null,
    val model: String? = null,
    val steps: Int? = null,
    val startedAtMs: Long? = null,
    val kind: String? = null
)

@Serializable
data class ActiveProgress(
    val title: String? = null,
    val summary: String? = null,
    val status: String? = null,
    val phase: String? = null,
    val kind: String? = null,
    val lane: String? = null,
    val workerModel: String? = null,
    val percent: Int? = null,
    val done: Int? = null,
    val total: Int? = null,
    val open: Int? = null,
    val blocked: Int? = null,
    val runningWorkers: Int? = null,
    val runningJobs: Int? = null,
    val pendingApprovals: Int? = null,
    val planStatus: String? = null,
    val planTitle: String? = null,
    val goalStatus: String? = null,
    val goalObjective: String? = null,
    val goalRound: Int? = null,
    val goalMaxRounds: Int? = null,
    val touchedFilesCount: Int? = null,
    val lastVerificationPassed: Boolean? = null,
    val liveStep: ActiveProgressLiveStep? = null,
    val currentStep: String? = null,
    val workersPreview: List<ActiveProgressWorkerPreview> = emptyList()
)

@Immutable
@Serializable
data class AgentSummary(
    val id: String = "",
    val name: String = "",
    val title: String = "",
    val description: String = "",
    val role: String = "assistant",
    val avatarUrl: String? = null,
    val avatarDataUrl: String? = null,
    @Serializable(with = FlexibleStringSerializer::class)
    val avatarVersion: String? = null,
    val avatarShape: String = "circle",
    val avatarColor: String = "",
    val avatarStyle: String? = null,
    val createdAt: Long = 0L,
    val createdAtMs: Long = 0L,
    val updatedAt: Long = 0L,
    val updatedAtMs: Long = 0L,
    val isActive: Boolean = false,
    val isRunning: Boolean = false,
    val isComposingMessage: Boolean = false,
    val lastEntry: LastEntry? = null,
    val lastMessageId: String? = null,
    val lastMessagePreview: String? = null,
    val lastMessagePreviewSource: String? = null,
    val lastMessageAuthorId: String? = null,
    val newestEntryId: String? = null,
    val hasUnread: Boolean = false,
    val unreadCount: Int = 0,
    val lastViewedAt: Long = 0L,
    val lastActivityAt: Long = 0L,
    val awaitingUserResponse: JsonElement? = null,
    val notificationsEnabled: Boolean = true,
    val notifyOnUpdatesEnabled: Boolean = true,
    val isHiddenFromSidebar: Boolean = false,
    val origin: String = "user",
    val isGroup: Boolean = false,
    val memberIds: List<String> = emptyList(),
    val lastMessageAt: Long? = null,
    val pendingAction: PendingAction? = null,
    val activeProgress: ActiveProgress? = null,
    val voiceId: String? = null,
    val voiceSpeed: Float? = null,
    val voice: VoicePreference? = null,
    val isMain: Boolean = false,
    val ownerUserId: String? = null,
    val ownerUsername: String? = null,
    val ownerDisplayName: String? = null
) {
    val sortTimestamp: Long
        get() = lastMessageAt ?: maxOf(lastActivityAt, updatedAt, updatedAtMs, createdAt, createdAtMs)
}

@Serializable
data class AgentsEnvelope(
    val agents: List<AgentSummary> = emptyList()
)

@Serializable
data class CreateAgentResponse(
    val agent: AgentSummary,
    val transcript: List<TranscriptEntry> = emptyList()
)

@Serializable
data class AgentWrapperResponse(
    val agent: AgentSummary
)

@Serializable
data class DeleteAgentsResponse(
    val ok: Boolean = true,
    val deletedIds: List<String> = emptyList(),
    val failedAgentIds: List<String> = emptyList(),
    val refusedAgentIds: List<String> = emptyList()
)

@Serializable
data class EntryAuthor(
    val id: String = "",
    val name: String = "",
    val kind: String? = null
)

@Serializable
data class EntryAgentRef(
    val kind: String? = null,
    val id: String = "",
    val name: String? = null
)

@Immutable
@Serializable
data class AttachmentRef(
    val kind: String? = null,
    val path: String? = null,
    val filePath: String? = null,
    @SerialName("file_path") val filePathSnake: String? = null,
    val url: String? = null,
    val imageUrl: String? = null,
    @SerialName("image_url") val imageUrlSnake: String? = null,
    val dataUrl: String? = null,
    val fileName: String? = null,
    @SerialName("file_name") val fileNameSnake: String? = null,
    val name: String? = null,
    val alt: String? = null,
    val mimeType: String? = null,
    @SerialName("mime_type") val mimeTypeSnake: String? = null,
    val type: String? = null,
    val width: Int? = null,
    val height: Int? = null,
    val sizeBytes: Long? = null,
    @SerialName("size_bytes") val sizeBytesSnake: Long? = null,
    val transcript: String? = null,
    val durationMs: Long? = null,
    @SerialName("duration_ms") val durationMsSnake: Long? = null,
    val peaks: List<Float>? = null,
    val caption: String? = null,
    val sourceEntryId: String? = null,
    val audioStatus: String? = null,
    @SerialName("audio_status") val audioStatusSnake: String? = null,
    val audioError: String? = null,
    @SerialName("audio_error") val audioErrorSnake: String? = null,
    val liveStreamUrl: String? = null,
    @SerialName("live_stream_url") val liveStreamUrlSnake: String? = null
) {
    val resolvedPath: String?
        get() = path ?: filePath ?: filePathSnake ?: url ?: imageUrl ?: imageUrlSnake ?: dataUrl

    val resolvedName: String
        get() {
            val explicit = fileName ?: fileNameSnake ?: name
            if (!explicit.isNullOrBlank()) return explicit
            val fromPath = resolvedPath
                ?.substringBefore('?')
                ?.substringBefore('#')
                ?.substringAfterLast('/')
                ?.takeIf { it.isNotBlank() }
                ?: return "file"
            return runCatching {
                java.net.URLDecoder.decode(fromPath.replace("+", "%2B"), "UTF-8")
            }.getOrDefault(fromPath)
        }

    val resolvedMime: String?
        get() = mimeType ?: mimeTypeSnake ?: type?.takeIf { it.contains('/') }

    val resolvedSizeBytes: Long? get() = sizeBytes ?: sizeBytesSnake
    val resolvedDurationMs: Long? get() = durationMs ?: durationMsSnake
    val resolvedAudioStatus: String?
        get() = (audioStatus ?: audioStatusSnake)?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
    val resolvedAudioError: String?
        get() = (audioError ?: audioErrorSnake)?.trim()?.takeIf { it.isNotEmpty() }
    val resolvedLiveStreamUrl: String?
        get() = (liveStreamUrl ?: liveStreamUrlSnake)?.trim()?.takeIf { it.isNotEmpty() }
}

@Serializable
data class ApprovalSource(
    val kind: String = "",
    val subagentId: String? = null,
    val subagentType: String? = null,
    val workerName: String? = null,
    val taskSummary: String? = null
)

@Serializable
data class TranscriptEntry(
    val kind: String = "",
    val id: String = "",
    val seq: Long = 0L,
    val timestampMs: Long = 0L,
    val createdAtMs: Long = 0L,
    val batchId: String? = null,
    val clientNonce: String? = null,
    val requestId: String? = null,
    val branched: Boolean? = null,
    val author: EntryAuthor? = null,
    val replyTo: String? = null,
    val senderName: String? = null,
    // message fields
    val role: String? = null,
    val content: String? = null,
    val richText: JsonElement? = null,
    @SerialName("rich_text") val richTextSnake: JsonElement? = null,
    val isStreaming: Boolean? = null,
    val channel: String? = null,
    val fromAgent: JsonElement? = null,
    val toAgent: EntryAgentRef? = null,
    val message: JsonObject? = null,
    val attachments: List<AttachmentRef>? = null,
    val selectedImages: List<AttachmentRef>? = null,
    val images: List<AttachmentRef>? = null,
    val media: List<AttachmentRef>? = null,
    val files: List<AttachmentRef>? = null,
    // send-message fields
    val streaming: Boolean? = null,
    val respondedValue: JsonElement? = null,
    val widgetDismissed: Boolean? = null,
    val formResolution: JsonElement? = null,
    val credentialResolution: JsonElement? = null,
    // user-attachment fields
    @SerialName("file_path") val filePath: String? = null,
    @SerialName("file_name") val fileName: String? = null,
    val mimeType: String? = null,
    @SerialName("mime_type") val mimeTypeSnake: String? = null,
    val type: String? = null,
    val sizeBytes: Long? = null,
    @SerialName("size_bytes") val sizeBytesSnake: Long? = null,
    val width: Int? = null,
    val height: Int? = null,
    val peaks: List<Float>? = null,
    val transcript: String? = null,
    // reasoning / thinking fields
    val text: String? = null,
    val durationMs: Long? = null,
    @SerialName("duration_ms") val durationMsSnake: Long? = null,
    // tool-call / tool-result fields
    val toolCallId: String? = null,
    val name: String? = null,
    val input: JsonElement? = null,
    val output: JsonElement? = null,
    val isError: Boolean? = null,
    val status: String? = null,
    // context-compaction / turn fields
    val summary: String? = null,
    val tokensBefore: Long? = null,
    val tokensAfter: Long? = null,
    val forced: Boolean? = null,
    val turnId: String? = null,
    val error: String? = null,
    // normalised fields if sent directly on wire
    val approvalType: String? = null,
    val title: String? = null,
    val subtitle: String? = null,
    val detail: String? = null,
    val expiresAtMs: Long? = null,
    val formType: String? = null,
    val prompt: String? = null,
    val resolved: Boolean? = null,
    val reason: String? = null,
    val target: String? = null,
    val vncUrl: String? = null,
    val subagentId: String? = null,
    val source: ApprovalSource? = null,
    // reactions (emoji -> userIds) & thumbs feedback ('up' | 'down' | null)
    val reactions: Map<String, List<String>>? = null,
    val feedback: String? = null,
    // voice call receipt record (kind == "voice-call" or send-message voice-call-receipt)
    val call: VoiceCallRecord? = null,
    val conversation: JsonObject? = null,
    val callId: String? = null,
    val startedAtMs: Long? = null,
    val endedAtMs: Long? = null,
    val ending: String? = null,
    val turns: kotlinx.serialization.json.JsonElement? = null,
    // voice memo flag
    @SerialName("voice_memo") val voiceMemo: Boolean = false,
    @SerialName("voiceMemo") val voiceMemoCamel: Boolean = false,
    // edit / regenerate / thread metadata
    val editedAtMs: Long? = null,
    val regeneratedFromEntryId: String? = null,
    val replyCount: Int = 0,
    // render-card fields (kind == "render-card" or send-message card)
    val cardType: String? = null,
    val data: JsonObject? = null,
    val card: JsonObject? = null,
    // local-only optimistic state
    val localStatus: String? = null, // "sending" | "queued" | "failed" | null
    val localError: String? = null
) {
    val effectiveTimestampMs: Long
        get() = if (timestampMs > 0L) timestampMs else createdAtMs

    val resolvedMimeType: String?
        get() = mimeType ?: mimeTypeSnake ?: type

    val resolvedSizeBytes: Long?
        get() = sizeBytes ?: sizeBytesSnake

    val resolvedDurationMs: Long?
        get() = durationMs ?: durationMsSnake

    fun allAttachments(): List<AttachmentRef> {
        fun parseAttachmentObject(obj: JsonObject, fallbackKind: String? = null): AttachmentRef? {
            val resolvedObjPath = obj["path"]?.str
                ?: obj["filePath"]?.str
                ?: obj["file_path"]?.str
                ?: obj["url"]?.str
                ?: obj["imageUrl"]?.str
                ?: obj["image_url"]?.str
                ?: obj["audioUrl"]?.str
                ?: obj["videoUrl"]?.str
                ?: obj["dataUrl"]?.str
            val rawMime = obj["mimeType"]?.str
                ?: obj["mime_type"]?.str
                ?: obj["contentType"]?.str
                ?: obj["type"]?.str?.takeIf { it.contains('/') }
            val rawName = obj["fileName"]?.str
                ?: obj["file_name"]?.str
                ?: obj["name"]?.str
                ?: obj["alt"]?.str?.takeIf { !resolvedObjPath.isNullOrBlank() && it.contains('.') }
            if (resolvedObjPath.isNullOrBlank() && rawName.isNullOrBlank()) return null
            val kind = obj["kind"]?.str?.takeIf { it.isNotBlank() } ?: fallbackKind
            return AttachmentRef(
                kind = kind,
                path = obj["path"]?.str ?: obj["filePath"]?.str ?: obj["file_path"]?.str,
                filePath = obj["filePath"]?.str,
                filePathSnake = obj["file_path"]?.str,
                url = obj["url"]?.str ?: obj["audioUrl"]?.str ?: obj["videoUrl"]?.str,
                imageUrl = obj["imageUrl"]?.str,
                imageUrlSnake = obj["image_url"]?.str,
                dataUrl = obj["dataUrl"]?.str,
                fileName = obj["fileName"]?.str ?: obj["file_name"]?.str ?: obj["name"]?.str,
                alt = obj["alt"]?.str,
                mimeType = rawMime,
                width = obj["width"]?.intVal,
                height = obj["height"]?.intVal,
                sizeBytes = obj["sizeBytes"]?.longVal ?: obj["size_bytes"]?.longVal,
                transcript = obj["transcript"]?.str,
                durationMs = obj["durationMs"]?.longVal ?: obj["duration_ms"]?.longVal,
                peaks = (obj["peaks"] as? JsonArray)?.mapNotNull { it.floatVal },
                caption = obj["caption"]?.str?.takeIf { it.isNotBlank() },
                audioStatus = obj["audioStatus"]?.str,
                audioStatusSnake = obj["audio_status"]?.str,
                audioError = obj["audioError"]?.str,
                audioErrorSnake = obj["audio_error"]?.str
            )
        }

        fun mapMsgTypeToKind(msgType: String): String? = when (msgType.lowercase()) {
            "image", "photo" -> "image"
            "audio", "voice", "voice-memo", "voice_memo" -> "audio"
            "video" -> "video"
            else -> null
        }

        fun isLikelyPlainWebPageUrl(url: String, mime: String?): Boolean {
            if (!mime.isNullOrBlank() && mime.contains('/')) return false
            val lower = url.trim().lowercase()
            if (!lower.startsWith("http://") && !lower.startsWith("https://")) return false
            val pathPart = lower.substringBefore('?').substringBefore('#')
            val ext = pathPart.substringAfterLast('/', "").substringAfterLast('.', "")
            val knownMediaOrDocExts = setOf(
                "png", "jpg", "jpeg", "jfif", "webp", "gif", "heic", "heif", "avif", "bmp", "svg",
                "mp3", "wav", "m4a", "ogg", "oga", "opus", "aac", "flac", "weba",
                "mp4", "mov", "webm", "mkv", "avi", "m4v", "ogv",
                "pdf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "csv", "txt", "md", "json", "zip", "tar", "gz"
            )
            return ext !in knownMediaOrDocExts
        }

        val combined = buildList {
            attachments?.let { addAll(it) }
            selectedImages?.let { addAll(it) }
            images?.let { addAll(it) }
            media?.let { addAll(it) }
            files?.let { addAll(it) }
            val msgObj = message
            if (msgObj != null) {
                listOf("attachments", "selectedImages", "images", "media", "files").forEach { key ->
                    val arr = msgObj[key] as? JsonArray ?: return@forEach
                    val inferredKind = when (key) {
                        "selectedImages", "images" -> "image"
                        else -> null
                    }
                    arr.forEach { elem ->
                        when (elem) {
                            is JsonObject -> parseAttachmentObject(elem, inferredKind)?.let { add(it) }
                            is JsonPrimitive -> {
                                val s = elem.contentOrNull?.trim().orEmpty()
                                if (s.isNotEmpty()) {
                                    add(
                                        AttachmentRef(
                                            kind = inferredKind,
                                            url = if (s.contains("://") || s.startsWith("data:")) s else null,
                                            path = if (!s.contains("://") && !s.startsWith("data:")) s else null
                                        )
                                    )
                                }
                            }
                            else -> Unit
                        }
                    }
                }
                listOf("attachment", "image", "file", "audio", "video", "media").forEach { key ->
                    val singular = msgObj[key] as? JsonObject ?: return@forEach
                    val inferredKind = mapMsgTypeToKind(key)
                    parseAttachmentObject(singular, inferredKind)?.let { add(it) }
                }
                val msgType = msgObj["type"]?.str?.trim().orEmpty().lowercase()
                val directAttachmentTypes = setOf(
                    "attachment", "image", "photo", "file", "audio", "video",
                    "voice", "voice-memo", "voice_memo", "media"
                )
                val structuredCardTypes = setOf(
                    "render-card", "widget", "user-form", "voice-call", "voice-call-receipt",
                    "routine-suggestion", "auto-review-approval", "approval", "secret-request",
                    "credential-request", "handoff", "box-handoff", "permission-request"
                )
                if (msgType in directAttachmentTypes || (msgType !in structuredCardTypes && msgType != "text")) {
                    val directRef = parseAttachmentObject(msgObj, mapMsgTypeToKind(msgType))
                    val directPath = directRef?.resolvedPath?.trim().orEmpty()
                    if (directRef != null && directPath.isNotEmpty()) {
                        val isPlainWebLink = msgType == "attachment" && isLikelyPlainWebPageUrl(directPath, directRef.resolvedMime)
                        if (!isPlainWebLink) {
                            add(directRef)
                        }
                    }
                }
            }
        }
        if (combined.size <= 1) return combined
        val seen = LinkedHashSet<String>()
        return combined.filter { ref ->
            val key = ref.resolvedPath?.takeIf { it.isNotBlank() }
                ?: ref.dataUrl?.takeIf { it.isNotBlank() }
                ?: "${ref.resolvedName}:${ref.resolvedSizeBytes ?: -1L}"
            seen.add(key)
        }
    }
}

internal val JsonElement.str: String?
    get() = (this as? JsonPrimitive)?.contentOrNull

internal val JsonElement.boolVal: Boolean?
    get() = (this as? JsonPrimitive)?.booleanOrNull

internal val JsonElement.intVal: Int?
    get() = (this as? JsonPrimitive)?.intOrNull

internal val JsonElement.longVal: Long?
    get() = (this as? JsonPrimitive)?.longOrNull

internal val JsonElement.floatVal: Float?
    get() = (this as? JsonPrimitive)?.floatOrNull

@Serializable
data class TranscriptWindowResponse(
    val entries: List<TranscriptEntry> = emptyList(),
    val nextBeforeSeq: Long? = null,
    val threadCounts: Map<String, Int> = emptyMap(),
    val cloudAgentPeerIds: List<String> = emptyList()
)

@Serializable
data class SendPromptResponse(
    val accepted: Boolean = true,
    val nonce: String? = null,
    val messageId: String? = null,
    val entries: List<TranscriptEntry> = emptyList()
)

@Serializable
data class NotificationsSettings(
    // Host defaults global notifications ON; a missing field must not render the bell as muted.
    @Serializable(with = LenientBooleanSerializer::class)
    val isEnabled: Boolean = true
)

@Serializable
data class AutoReviewInstructions(
    @Serializable(with = LenientBooleanSerializer::class)
    val isEnabled: Boolean = false,
    val allowInstructions: List<String> = emptyList(),
    val blockInstructions: List<String> = emptyList()
)

@Serializable
data class SidebarSection(
    val id: String = "",
    val name: String = "",
    val agentIds: List<String> = emptyList(),
    val collapsed: Boolean = false,
    val title: String = ""
) {
    val displayTitle: String
        get() = normalizeTitle(title.ifBlank { name })

    companion object {
        private val CONTROL_CHARS = Regex("[\\u0000-\\u001F\\u007F-\\u009F]")
        private val MULTI_SPACE = Regex("\\s+")

        fun normalizeTitle(raw: String): String {
            val cleaned = raw
                .replace(CONTROL_CHARS, " ")
                .replace(MULTI_SPACE, " ")
                .trim()
            return if (cleaned.length > 32) cleaned.take(32).trimEnd() else cleaned
        }
    }
}

@Serializable
data class HostSettings(
    val notifications: NotificationsSettings = NotificationsSettings(),
    val autoReviewInstructions: AutoReviewInstructions = AutoReviewInstructions(),
    val localToolPermission: String = "ask",
    val localToolPermissionByMachineId: Map<String, String> = emptyMap(),
    @Serializable(with = LenientBooleanSerializer::class)
    val highRiskCommandApprovalEnabled: Boolean = true,
    @Serializable(with = LenientBooleanSerializer::class)
    val webauthnProxyEnabled: Boolean = true,
    val pinnedAgentIds: List<String> = emptyList(),
    val sidebarSections: List<SidebarSection> = emptyList(),
    val collapsedSectionIds: List<String> = emptyList(),
    val userTimeZone: String = "",
    @Serializable(with = LenientBooleanSerializer::class)
    val userTimeZoneOverride: Boolean = false,
    @Serializable(with = LenientBooleanSerializer::class)
    val hasSeenOnboarding: Boolean = true,
    @Serializable(with = LenientBooleanSerializer::class)
    val hapticFeedbackEnabled: Boolean = true,
    @Serializable(with = LenientBooleanSerializer::class)
    val botColorInChatEnabled: Boolean = false,
    val notificationSound: String = "ping-1-open-blip",
    @Serializable(with = LenientBooleanSerializer::class)
    val playNotificationSound: Boolean = true,
    @Serializable(with = LenientBooleanSerializer::class)
    val streamingReplies: Boolean = false,
    val osLocale: String? = null,
    val mainAgentId: String? = null
)

@Serializable
data class HostStatusResponse(
    val hostVersion: String = "",
    val latestHostVersion: String? = null,
    val hostUpdateAvailable: Boolean = false,
    val isBusy: Boolean = false,
    val capabilities: List<String> = emptyList()
)

@Serializable
data class ForeverBoxWindow(
    val windowIndex: Int = 0,
    val vncUrl: String = ""
)

@Serializable
data class ForeverBoxStatus(
    val agentId: String = "",
    val state: String = "stopped",
    val vncUrl: String? = null,
    val windows: List<ForeverBoxWindow> = emptyList(),
    val imageUpdateAvailable: Boolean = false,
    val hostVersion: String? = null,
    val hostUpdateAvailable: Boolean = false,
    val handoff: JsonObject? = null
)

@Serializable
data class QuickPhrase(
    val id: String = "",
    val text: String = ""
)

@Serializable
data class SuggestionItem(
    val type: String = "ai",
    val id: String? = null,
    val text: String = ""
)

@Serializable
data class SuggestionSettings(
    val enabled: Boolean = true,
    val aiEnabled: Boolean = true,
    val completionEnabled: Boolean = true,
    val learningEnabled: Boolean = true,
    val localCompletionEnabled: Boolean = true,
    val displayStyle: String = "strip",
    val quickPhrases: List<QuickPhrase> = emptyList(),
    val updatedAt: JsonPrimitive? = null
)

@Serializable
data class QuickPhrasesResponse(
    val ok: Boolean = true,
    val quickPhrases: List<QuickPhrase> = emptyList(),
    val updatedAt: JsonPrimitive? = null
)

@Serializable
data class SuggestionsResponse(
    val enabled: Boolean = true,
    val aiEnabled: Boolean = true,
    val completionEnabled: Boolean? = null,
    val runningChipsEnabled: Boolean? = null,
    val quickPhrases: List<QuickPhrase> = emptyList(),
    val aiSuggestions: List<String> = emptyList(),
    val frequentSuggestions: List<String> = emptyList(),
    val completionCandidates: List<String> = emptyList(),
    val learningEnabled: Boolean = true,
    val localCompletionEnabled: Boolean = true,
    val displayStyle: String = "strip",
    val suggestions: List<String> = emptyList(),
    val items: List<SuggestionItem> = emptyList(),
    val source: String = "empty",
    val cached: Boolean = false,
    val lang: String? = null,
    val agentId: String? = null,
    val requestId: String? = null,
    val historyId: String? = null,
    val draft: String? = null
)

@Serializable
data class InlineCompletionResponse(
    val enabled: Boolean = false,
    val text: String = "",
    val completion: String = "",
    val source: String = "empty",
    val cached: Boolean = false,
    val lang: String? = null
)

@Serializable
data class DeletableMessage(
    val id: String = "",
    val kind: String = "message",
    val role: String = "assistant",
    val text: String = "",
    val timestampMs: Long = 0L,
    val senderName: String? = null
)

@Serializable
data class DeleteMessagesListResponse(
    val ok: Boolean = true,
    val agentId: String = "",
    val messages: List<DeletableMessage> = emptyList()
)

@Serializable
data class DeleteMessagesResponse(
    val ok: Boolean = true,
    val agentId: String = "",
    val deletedIds: List<String> = emptyList(),
    val remainingCount: Int = 0
)

@Serializable
data class UploadChunkResponse(
    val committedPath: String? = null
)

@Serializable
data class ReadAttachmentImageResponse(
    val dataUrl: String = ""
)

@Serializable
data class ReadAttachmentChunkResponse(
    val bytesBase64: String = "",
    val totalSize: Long = 0L,
    val mime: String = "application/octet-stream"
)

@Serializable
data class ReadAttachmentTextResponse(
    val text: String = "",
    val truncated: Boolean = false
)

@Serializable
data class LocalFileItem(
    val name: String = "",
    val path: String = "",
    val sizeBytes: Long = 0L,
    val contentType: String = "application/octet-stream",
    val updatedAtMs: Long = 0L,
    val etag: String? = null
)

@Serializable
data class LocalFilesResponse(
    val files: List<LocalFileItem> = emptyList(),
    val totalBytes: Long = 0L,
    val canEdit: Boolean = true
)

@Serializable
data class NotificationItem(
    val id: String = "",
    val type: String = "reply",
    val agentId: String = "",
    val title: String = "",
    val body: String = "",
    val createdAt: String = "",
    val deepLink: String = ""
)

@Serializable
data class SearchCoverage(
    val kind: String = "complete",
    val continuation: String? = null,
    val scannedUntilMs: Long? = null
)

@Serializable
data class MatchedBotSummary(
    val agentId: String = "",
    val name: String = "",
    val title: String = "",
    val description: String = "",
    val avatarUrl: String? = null,
    val avatarShape: String? = null,
    val avatarColor: String? = null,
    val avatarStyle: String? = null,
    val isGroup: Boolean = false,
    val updatedAtMs: Long = 0L
)

@Serializable
data class SearchAgentHit(
    val agentId: String = "",
    val entryId: String? = null,
    val snippet: String = "",
    val timestampMs: Long = 0L,
    val timestamp: Long = 0L,
    val role: String? = null,
    val seq: Long? = null,
    val agentName: String? = null,
    val kind: String? = null,
    val matchStart: Int? = null,
    val matchEnd: Int? = null
) {
    val effectiveTimestampMs: Long
        get() = if (timestampMs > 0L) timestampMs else timestamp
}

@Serializable
data class SearchAgentsResponse(
    val items: List<SearchAgentHit> = emptyList(),
    val matches: List<SearchAgentHit> = emptyList(),
    val bots: List<MatchedBotSummary> = emptyList(),
    val coverage: SearchCoverage? = null,
    val continuation: String? = null,
    val nextCursor: String? = null
) {
    val resolvedMatches: List<SearchAgentHit>
        get() = matches.ifEmpty { items }

    val effectiveContinuation: String?
        get() = coverage?.continuation ?: continuation ?: nextCursor

    fun normalized(): SearchAgentsResponse {
        val merged = matches.ifEmpty { items }
        return copy(items = merged, matches = merged)
    }
}

@Serializable
data class SearchMediaHit(
    val agentId: String = "",
    val entryId: String = "",
    val path: String = "",
    val fileName: String = "",
    val mimeType: String = "",
    val kind: String = "",
    val timestampMs: Long = 0L,
    val timestamp: Long = 0L,
    val agentName: String? = null
) {
    val effectiveTimestampMs: Long
        get() = if (timestampMs > 0L) timestampMs else timestamp
}

@Serializable
data class SearchMediaResponse(
    val items: List<SearchMediaHit> = emptyList(),
    val matches: List<SearchMediaHit> = emptyList(),
    val nextCursor: String? = null,
    val continuation: String? = null,
    val coverage: SearchCoverage? = null
) {
    val resolvedMatches: List<SearchMediaHit>
        get() = matches.ifEmpty { items }

    val effectiveContinuation: String?
        get() = coverage?.continuation ?: continuation ?: nextCursor

    fun normalized(): SearchMediaResponse {
        val merged = matches.ifEmpty { items }
        return copy(items = merged, matches = merged)
    }
}

@Serializable
data class SearchConversationHit(
    val entryId: String = "",
    val snippet: String = "",
    val timestampMs: Long = 0L,
    val timestamp: Long = 0L,
    val role: String? = null,
    val seq: Long? = null,
    val agentName: String? = null,
    val matchStart: Int? = null,
    val matchEnd: Int? = null
) {
    val effectiveTimestampMs: Long
        get() = if (timestampMs > 0L) timestampMs else timestamp
}

@Serializable
data class SearchConversationResponse(
    val items: List<SearchConversationHit> = emptyList(),
    val matches: List<SearchConversationHit> = emptyList(),
    val isComplete: Boolean = true,
    val nextBeforeSeq: Long? = null,
    val continuation: String? = null,
    val coverage: SearchCoverage? = null
) {
    val resolvedMatches: List<SearchConversationHit>
        get() = matches.ifEmpty { items }

    val effectiveContinuation: String?
        get() = coverage?.continuation ?: continuation

    fun normalized(): SearchConversationResponse {
        val merged = matches.ifEmpty { items }
        return copy(items = merged, matches = merged)
    }
}

@Serializable
data class AutomationItem(
    val id: String = "",
    val name: String = "",
    val triggerType: String = "cron",
    val cron: String = "",
    val enabled: Boolean = true,
    val prompt: String = "",
    val lastRunAt: Long? = null,
    val nextRunAt: Long? = null,
    @SerialName("nextRunAtMs")
    val nextRunAtMs: Long? = null,
    val lastStatus: String? = null,
    val agentId: String? = null,
    val timeZone: String? = null,
    val triggerDescription: String? = null,
    val eventTrigger: JsonObject? = null,
    val deliveryTarget: String? = null,
    val unattendedPolicy: String? = null
)

@Serializable
data class AutomationWebhookCredential(
    val id: String = "",
    val automationId: String = "",
    val webhookId: String = "",
    val url: String = "",
    val webhookUrl: String = "",
    val secret: String = "",
    val key: String = "",
    val header: String = ""
) {
    val resolvedWebhookId: String
        get() = webhookId.ifBlank { id }

    val resolvedUrl: String
        get() = webhookUrl.ifBlank { url }

    val resolvedKey: String
        get() = key.ifBlank { secret }

    val resolvedHeader: String
        get() = header.ifBlank {
            resolvedKey.takeIf { it.isNotBlank() }?.let { "Authorization: Bearer $it" }.orEmpty()
        }
}

@Serializable
data class RoutineRunRecord(
    val id: String = "",
    val automationId: String = "",
    val status: String = "unknown",
    val startedAtMs: Long = 0L,
    val finishedAtMs: Long = 0L,
    val durationMs: Long? = null,
    val trigger: String? = null,
    val output: String? = null,
    val summary: String? = null,
    val detail: String? = null,
    val error: String? = null
) {
    val effectiveOutput: String?
        get() = output?.takeIf { it.isNotBlank() }
            ?: summary?.takeIf { it.isNotBlank() }
            ?: detail?.takeIf { it.isNotBlank() }
            ?: error?.takeIf { it.isNotBlank() }

    val effectiveDurationMs: Long?
        get() = durationMs ?: if (finishedAtMs > startedAtMs && startedAtMs > 0L) finishedAtMs - startedAtMs else null
}

@Serializable
data class AgentMemoryPolicy(
    val learnEnabled: Boolean = false,
    val sharedMemoryAccess: String = "read_write",
    val externalProviderEnabled: Boolean = true
)

@Serializable
data class BotMemoryResponse(
    val agentId: String = "",
    val content: String = "",
    val profile: String = "",
    val items: List<BotMemoryEntry> = emptyList(),
    val entries: List<BotMemoryEntry> = emptyList(),
    val activeCount: Int = 0,
    val archivedCount: Int = 0,
    val budgetChars: Int? = null,
    val usedChars: Int? = null,
    val usagePct: Int? = null,
    val learnEnabled: Boolean = false,
    val policy: AgentMemoryPolicy? = null,
    val lastExtractedAtMs: Long = 0L,
    val lastDreamAtMs: Long = 0L,
    val externalProviderKind: String? = null,
    val externalProviderLabel: String? = null,
    val updatedAtMs: Long = 0L,
    val readOnly: Boolean = false,
    val source: String? = null
) {
    val allEntries: List<BotMemoryEntry>
        get() = if (entries.isNotEmpty()) entries else items

    val resolvedContent: String
        get() = content.ifBlank { profile }
}

@Serializable
data class BotMemoryEntry(
    val id: String = "",
    val scope: String = "agent",
    val category: String = "fact",
    val status: String = "active",
    val title: String? = null,
    val date: String? = null,
    val content: String = "",
    val kind: String? = null,
    val confidence: Double = 1.0,
    val evidenceCount: Int = 1,
    val pinned: Boolean = false,
    val source: String = "manual",
    val updatedAtMs: Long = 0L
)

@Serializable
data class MemoryExtractResponse(
    val ok: Boolean = true,
    val added: Int = 0,
    val superseded: Int = 0,
    val reinforced: Int = 0,
    val archived: Int = 0,
    val skippedReason: String? = null
)

@Serializable
data class MemoryDreamResponse(
    val ok: Boolean = true,
    val scannedAgents: Int = 0,
    val merged: Int = 0,
    val superseded: Int = 0,
    val archived: Int = 0,
    val skippedReason: String? = null
)

data class BotDetailCacheEntry(
    val boxStatus: ForeverBoxStatus? = null,
    val contextInfo: ContextInspectionResponse? = null,
    val automations: List<AutomationItem> = emptyList(),
    val skills: List<SkillItem> = emptyList()
)

@Serializable
data class ComputerNodeInfo(
    val id: String = "",
    val label: String = "",
    val connected: Boolean = false,
    val platform: String = "",
    val capabilities: List<String> = emptyList(),
    val diskPressure: BoxDiskPressure? = null,
    val localToolPermission: String? = null
)

@Serializable
data class ComputersListResponse(
    val available: Boolean = false,
    val computers: List<ComputerNodeInfo> = emptyList(),
    val diskPressure: BoxDiskPressure? = null
)

@Serializable
data class WorkflowItem(
    val id: String = "",
    val name: String = "",
    val description: String? = null,
    val publishedByCurrentUser: Boolean = false
)

@Serializable
data class ContextInspectionResponse(
    val agentId: String = "",
    val usedTokens: Long = 0L,
    val contextWindowTokens: Long = 0L,
    val remainingTokens: Long = 0L
)

@Serializable
data class VoiceSessionResponse(
    val clientSecret: String = "",
    val websocketUrl: String = "",
    val model: String = "",
    val expiresAtUnixSeconds: Long = 0L
)

@Serializable
data class SpeedRange(
    val min: Float = 0.5f,
    val max: Float = 2.0f,
    val default: Float = 1.0f
)

@Serializable
data class VoiceOption(
    val id: String = "",
    val name: String = "",
    val language: String? = null,
    val previewText: String? = null
)

@Serializable
data class VoiceOptionsResponse(
    val enabled: Boolean = true,
    val automatic: Boolean = true,
    val voices: List<VoiceOption> = emptyList(),
    val speed: SpeedRange = SpeedRange(),
    val speeds: List<Float> = listOf(0.75f, 1.0f, 1.25f, 1.5f)
)

@Serializable
data class VoicePreference(
    val id: String? = null,
    val voiceId: String? = null,
    val speed: Float? = null
) {
    val resolvedId: String?
        get() = id?.takeIf { it.isNotBlank() } ?: voiceId?.takeIf { it.isNotBlank() }
}

@Serializable
data class VoicePreferenceResponse(
    val ok: Boolean = true,
    val applied: Boolean = false,
    val voice: VoicePreference? = null
)

@Serializable
data class VoiceReplayResponse(
    val ok: Boolean = true,
    val audioBase64: String? = null,
    val audio: String? = null,
    val mimeType: String = "audio/wav",
    val cache: String? = null,
    val source: String? = null,
    val durationMs: Long? = null,
    val streamUrl: String? = null
) {
    val resolvedAudioBase64: String?
        get() = audioBase64?.takeIf { it.isNotBlank() } ?: audio?.takeIf { it.isNotBlank() }
}

@Serializable
data class AudioStreamTicketResponse(
    val ok: Boolean = true,
    val streamUrl: String = "",
    val mimeType: String = "audio/mpeg",
    val source: String? = null,
    val durationMs: Long? = null,
    val expiresAtMs: Long? = null
)

@Serializable
data class VoiceCallTurn(
    val id: String = "",
    val speaker: String = "assistant",
    val text: String = "",
    val atMs: Long = 0L,
    val timestampMs: Long = 0L,
    val hasCachedAudio: Boolean = false
) {
    val effectiveTimestampMs: Long
        get() = if (atMs > 0L) atMs else timestampMs
}

@Serializable
data class VoiceCallRecord(
    val callId: String = "",
    val id: String = "",
    val durationMs: Long = 0L,
    val startedAtMs: Long = 0L,
    val endedAtMs: Long = 0L,
    val ending: String? = null,
    val description: String? = null,
    val summary: String? = null,
    val turnCount: Int? = null,
    val turns: List<VoiceCallTurn> = emptyList()
)

@Serializable
data class RecordVoiceCallResponse(
    val ok: Boolean = true,
    val callId: String? = null,
    val entryId: String? = null
)

@Serializable
data class AudioTranscriptionResponse(
    val text: String = "",
    val duration: Double = 0.0,
    val language: String? = null
)

@Serializable
data class AudioSpeechJsonResponse(
    val audio: String = "",
    val mimeType: String = "audio/mpeg"
)

@Serializable
data class AvatarGenerateSuccess(
    val imageData: String? = null,
    val mimeType: String? = null
)

@Serializable
data class AvatarGenerateError(
    val error: String? = null,
    val modelRestricted: Boolean = false,
    val contentSafetyBlocked: Boolean = false,
    val providerStatusCode: Int? = null,
    val code: String? = null
)

@Serializable
data class AvatarGenerateResponse(
    val imageBase64: String? = null,
    val dataUrl: String? = null,
    val success: AvatarGenerateSuccess? = null,
    val error: JsonElement? = null
) {
    val parsedError: AvatarGenerateError?
        get() = when (val err = error) {
            is JsonPrimitive -> err.contentOrNull?.takeIf { it.isNotBlank() }?.let { AvatarGenerateError(error = it) }
            is JsonObject -> AvatarGenerateError(
                error = err["error"]?.str ?: err["message"]?.str,
                modelRestricted = err["modelRestricted"]?.boolVal == true,
                contentSafetyBlocked = err["contentSafetyBlocked"]?.boolVal == true,
                providerStatusCode = err["providerStatusCode"]?.intVal,
                code = err["code"]?.str
            )
            else -> null
        }

    val resolvedImageBase64: String?
        get() = success?.imageData?.takeIf { it.isNotBlank() }
            ?: imageBase64?.takeIf { it.isNotBlank() }
            ?: dataUrl?.substringAfter("base64,", "")?.takeIf { it.isNotBlank() }

    val resolvedMimeType: String
        get() = success?.mimeType?.takeIf { it.isNotBlank() }
            ?: dataUrl?.substringAfter("data:", "")?.substringBefore(";", "")?.takeIf { it.isNotBlank() }
            ?: "image/png"

    val errorMessage: String?
        get() = parsedError?.error

    val isModelRestricted: Boolean
        get() = parsedError?.modelRestricted == true

    val isContentSafetyBlocked: Boolean
        get() = parsedError?.contentSafetyBlocked == true

    fun normalized(): AvatarGenerateResponse {
        val b64 = resolvedImageBase64
        return if (imageBase64.isNullOrBlank() && !b64.isNullOrBlank()) {
            copy(imageBase64 = b64)
        } else {
            this
        }
    }
}

@Serializable
data class BoxDiskPressure(
    val level: String = "warn",
    val freeBytes: Long = 0L,
    val totalBytes: Long = 0L
) {
    val isActiveWarning: Boolean
        get() = level.trim().lowercase() in setOf("warn", "warning", "critical") &&
            (totalBytes > 0L || freeBytes > 0L)
}

@Serializable
data class LocalStatusResponse(
    val ok: Boolean = true,
    val initialized: Boolean = true,
    val needsModel: Boolean = false,
    val canConfigureModel: Boolean = false,
    val hostVersion: String = "",
    val defaultMachineId: String = "",
    val role: String? = null,
    val user: AccountUserInfo? = null
)

@Serializable
data class ModelProviderInfo(
    val id: String = "",
    val name: String = "",
    val apiFormat: String = "openai",
    val baseUrl: String = "",
    val hasApiKey: Boolean = false,
    val authType: String? = null,
    val oauthProviderId: String? = null,
    val oauthAccountId: String? = null,
    val accountLabel: String? = null,
    val oauthStatus: String? = null,
    val oauthExpiresAtMs: Long? = null
)

@Serializable
data class ModelProfileInfo(
    val id: String = "",
    val name: String = "",
    val providerId: String = "",
    val model: String = "",
    val contextWindowTokens: Int = 128000,
    val summaryThresholdTokens: Int? = null,
    val efforts: List<String> = emptyList()
)

@Serializable
data class ModelConfigPublic(
    val version: Int = 1,
    val providers: List<ModelProviderInfo> = emptyList(),
    val profiles: List<ModelProfileInfo> = emptyList(),
    val defaultRoute: RouteInfo? = null,
    val botRoutes: Map<String, RouteInfo> = emptyMap(),
    val botVoiceRoutes: Map<String, RouteInfo> = emptyMap(),
    val scenarioRoutes: Map<String, RouteInfo> = emptyMap()
)

@Serializable
data class ModelTestResponse(
    val ok: Boolean = false,
    val latencyMs: Long = 0L,
    val reply: String? = null,
    val replyPreview: String? = null,
    val model: String? = null,
    val message: String? = null,
    val error: String? = null
)

@Serializable
data class RouteInfo(
    val profileId: String = "",
    val effort: String = "default"
)

@Serializable
data class ModelGetResponse(
    val ok: Boolean = true,
    val config: ModelConfigPublic? = null,
    val configured: Boolean = false,
    val needsModel: Boolean = false,
    val canConfigureModel: Boolean = false
)

@Serializable
data class ModelSummaryProfile(
    val id: String = "",
    val name: String = "",
    val providerId: String = "",
    val providerName: String = "",
    val model: String = "",
    val authType: String = "api-key",
    val accountLabel: String? = null,
    val oauthStatus: String? = null,
    val oauthExpiresAtMs: Long? = null,
    val efforts: List<String> = emptyList(),
    val contextWindowTokens: Int? = null,
    val summaryThresholdTokens: Int? = null
)

@Serializable
data class CatalogModelEntry(
    val id: String = "",
    val displayName: String = "",
    val contextWindowTokens: Int = 128000,
    val modality: String = "chat",
    val hidden: Boolean = false
)

@Serializable
data class ActivityInboxItem(
    val id: String = "",
    val userId: String = "",
    val agentId: String? = null,
    val kind: String = "",
    val title: String = "",
    val body: String = "",
    val status: String = "unread",
    val payload: JsonObject? = null,
    val readAtMs: Long? = null,
    val resolvedAtMs: Long? = null,
    val createdAtMs: Long = 0L,
    val updatedAtMs: Long = 0L
)

@Serializable
data class ActivityInboxResponse(
    val ok: Boolean = true,
    val items: List<ActivityInboxItem> = emptyList(),
    val unreadCount: Int = 0
)

data class VoiceCallNudgeEvent(
    val agentId: String,
    val callId: String? = null,
    val reason: String? = null,
    val label: String? = null,
    val receivedAtMs: Long = System.currentTimeMillis()
)

data class IncomingVoiceCallEvent(
    val callId: String,
    val agentId: String,
    val agentName: String? = null,
    val agentTitle: String? = null,
    val avatarColor: String? = null,
    val avatarShape: String? = null,
    val avatarStyle: String? = null,
    val avatarUrl: String? = null,
    val reason: String? = null,
    val openingLine: String? = null,
    val urgent: Boolean = false,
    val createdAtMs: Long = System.currentTimeMillis(),
    val expiresAtMs: Long = System.currentTimeMillis() + 45_000L
)

@Serializable
data class ModelSummaryResponse(
    val ok: Boolean = true,
    val revision: String = "0",
    val defaultRoute: RouteInfo? = null,
    val botRoutes: Map<String, RouteInfo> = emptyMap(),
    val voiceCallRoute: RouteInfo? = null,
    val botVoiceRoutes: Map<String, RouteInfo> = emptyMap(),
    val profiles: List<ModelSummaryProfile> = emptyList(),
    val canEditDefaultRoute: Boolean = false
)

@Serializable
data class SetBotModelRouteResponse(
    val ok: Boolean = true,
    val agentId: String = "",
    val applied: String = "immediate",
    val wasBusy: Boolean = false,
    val route: RouteInfo? = null,
    val revision: String = ""
)

@Serializable
data class SetBotVoiceModelRouteResponse(
    val ok: Boolean = true,
    val agentId: String = "",
    val route: RouteInfo? = null,
    val revision: String = ""
)

@Serializable
data class SetDefaultModelRouteResponse(
    val ok: Boolean = true,
    val defaultRoute: RouteInfo? = null,
    val revision: String = ""
)

@Serializable
data class ProfileResponse(
    val displayName: String = "",
    val avatarDataUrl: String? = null,
    val updatedAtMs: Long = 0L,
    val id: String? = null,
    val username: String? = null,
    val role: String? = null,
    val hostName: String? = null,
    val updatedAt: String? = null
)

@Serializable
data class ConnectorInfo(
    val id: String = "",
    val name: String = "",
    val description: String = "",
    val transport: String = "",
    val kind: String = "",
    val category: String = "",
    val url: String? = null,
    val connected: Boolean = false,
    val enabled: Boolean = true,
    val installed: Boolean = false,
    val status: String = "",
    val tools: List<ConnectorToolItem> = emptyList(),
    val accounts: List<ConnectorAccount> = emptyList(),
    val customInstructions: String = "",
    val requiresAuth: Boolean = false,
    val oauthProvider: String? = null
)

@Serializable
data class ConnectorToolItem(
    val name: String = "",
    val description: String = "",
    val disabled: Boolean = false,
    val permission: String = "ask" // allow | ask | deny
)

@Serializable
data class ConnectorAccount(
    val id: String = "",
    val label: String = "",
    val email: String? = null,
    val status: String = "active",
    val isDefault: Boolean = false,
    val demo: Boolean = false
)

@Serializable
data class CuaDriverStatus(
    val available: Boolean = false,
    val installed: Boolean = false,
    val enabled: Boolean = false,
    val connected: Boolean = false,
    val version: String = "",
    val machineName: String = "",
    val capabilities: List<String> = emptyList(),
    val permissionMode: String = "ask"
)

@Serializable
data class SkillItem(
    val id: String = "",
    val agentId: String? = null,
    val name: String = "",
    val description: String? = null,
    val content: String = "",
    val publishedByCurrentUser: Boolean = false,
    val version: Int = 1,
    val authorType: String? = null,
    val pendingReviewCount: Int = 0,
    val updatedAtMs: Long = 0L
)

@Serializable
data class SkillRevision(
    val id: String = "",
    val version: Int = 1,
    val summary: String = "",
    val content: String = "",
    val createdAtMs: Long = 0L
)

@Serializable
data class ReactToMessageResponse(
    val ok: Boolean = true,
    val agentId: String = "",
    val entryId: String = "",
    val emoji: String = "",
    val reacted: Boolean = false,
    val reactions: Map<String, List<String>> = emptyMap()
)

@Serializable
data class ConnectorAccountsResponse(
    val ok: Boolean = true,
    val accounts: List<ConnectorAccount> = emptyList()
)

@Serializable
data class ConnectorAccountResponse(
    val ok: Boolean = true,
    val account: ConnectorAccount? = null
)

@Serializable
data class NotificationSettingsResponse(
    val frequency: String = "every-reply",
    val sound: String? = null,
    val playSound: Boolean? = null
)

@Serializable
data class ChangePasswordResponse(
    val ok: Boolean = true,
    val revokedDevicesCount: Int = 0
)

@Serializable
data class DeviceInfo(
    val id: String = "",
    val name: String = "",
    val deviceName: String = "",
    val platform: String = "",
    val clientKind: String = "",
    val lastSeenAt: Long = 0L,
    val lastSeenAtMs: Long = 0L,
    val createdAt: Long = 0L,
    val createdAtMs: Long = 0L,
    val revokedAtMs: Long? = null,
    val isCurrent: Boolean = false
) {
    val effectiveName: String
        get() = deviceName.ifBlank { name }.ifBlank { platform }.ifBlank { id }

    val effectiveLastSeenMs: Long
        get() = if (lastSeenAtMs > 0L) lastSeenAtMs else lastSeenAt
}

@Serializable
data class DeviceListResponse(
    val ok: Boolean = true,
    val devices: List<DeviceInfo> = emptyList()
)

@Serializable
data class EditMessageResponse(
    val ok: Boolean = true,
    val agentId: String = "",
    val entry: TranscriptEntry? = null,
    val rerun: Boolean = true,
    val branchedIds: List<String> = emptyList()
)

@Serializable
data class RegenerateMessageResponse(
    val ok: Boolean = true,
    val accepted: Boolean = true,
    val agentId: String = "",
    val branchedIds: List<String> = emptyList()
)

@Serializable
data class BranchConversationResponse(
    val ok: Boolean = true,
    val agent: AgentSummary? = null,
    val transcript: List<TranscriptEntry> = emptyList()
)

@Serializable
data class LinkPreviewData(
    val url: String = "",
    val canonicalUrl: String = "",
    val title: String = "",
    val description: String = "",
    val siteName: String = "",
    val hostname: String = "",
    val imageDataUrl: String? = null,
    val faviconDataUrl: String? = null,
    val fetchedAt: Long = 0L
)

@Serializable
data class LinkPreviewResponse(
    val ok: Boolean = true,
    val cached: Boolean = false,
    val preview: LinkPreviewData? = null
)

@Serializable
data class LibraryPin(
    val id: String = "",
    val agentId: String = "",
    val targetKind: String = "file",
    val targetId: String = "",
    val title: String = "",
    val subtitle: String? = null,
    val metadata: JsonObject? = null,
    val pinnedAtMs: Long = 0L
)

@Serializable
data class LibraryPinsResponse(
    val ok: Boolean = true,
    val pins: List<LibraryPin> = emptyList()
)

@Serializable
data class LibraryDoc(
    val id: String = "",
    val agentId: String = "",
    val title: String = "",
    val content: String = "",
    val format: String = "markdown",
    val version: Int = 1,
    val createdAtMs: Long = 0L,
    val updatedAtMs: Long = 0L
)

@Serializable
data class LibraryDocsResponse(
    val ok: Boolean = true,
    val docs: List<LibraryDoc> = emptyList()
)

@Serializable
data class LibraryDocResponse(
    val ok: Boolean = true,
    val doc: LibraryDoc? = null
)

// ---- Multi-Account Persistence ----

@Serializable
data class SavedAccountRecord(
    val id: String = "",
    val hostUrl: String = "",
    val username: String = "",
    val displayName: String = "",
    val role: String = "member",
    val token: String = "",
    val deviceId: String = "",
    val clientDeviceId: String = "",
    val isTailcat: Boolean = false,
    val tailcatLink: String = "",
    val updatedAtMs: Long = 0L,
    val avatarDataUrl: String? = null
)

// ---- Unified Plugin Platform & Declarative UI ----

@Serializable
data class PluginI18nText(
    val zh: String = "",
    val en: String = ""
) {
    fun resolve(isZh: Boolean): String = if (isZh) zh.ifBlank { en } else en.ifBlank { zh }
}

@Serializable
data class PluginConfigField(
    val key: String = "",
    val label: PluginI18nText = PluginI18nText(),
    val type: String = "string",
    val options: List<String> = emptyList(),
    val defaultValue: JsonElement? = null
)

@Serializable
data class PluginToolDef(
    val name: String = "",
    val description: String = "",
    val parameters: JsonObject? = null
)

@Serializable
data class PluginSlashCommandDef(
    val command: String = "",
    val title: PluginI18nText = PluginI18nText(),
    val description: PluginI18nText = PluginI18nText(),
    val actionId: String? = null,
    val insertText: String? = null
)

@Serializable
data class PluginRuntimeSlashCommand(
    val command: String = "",
    val title: PluginI18nText = PluginI18nText(),
    val description: PluginI18nText = PluginI18nText(),
    val actionId: String? = null,
    val insertText: String? = null,
    val pluginId: String = "",
    val pluginName: PluginI18nText = PluginI18nText()
)

@Serializable
data class PluginRuntimeTool(
    val name: String = "",
    val description: String = "",
    val pluginId: String = ""
)

@Serializable
data class PluginSlotDef(
    val id: String = "",
    val slot: String = "",
    val title: PluginI18nText = PluginI18nText(),
    val kind: String = "widget",
    val icon: String? = null,
    val badgeText: PluginI18nText? = null,
    val actionId: String? = null,
    val widget: JsonObject? = null
)

@Serializable
data class PluginRuntimeSlotItem(
    val pluginId: String = "",
    val pluginName: PluginI18nText = PluginI18nText(),
    val slotDefId: String = "",
    val slot: String = "",
    val title: PluginI18nText = PluginI18nText(),
    val kind: String = "widget",
    val icon: String? = null,
    val badgeText: PluginI18nText? = null,
    val widget: JsonObject? = null,
    val actionId: String? = null
)

@Serializable
data class InstalledPluginRecord(
    val id: String = "",
    val name: String = "",
    val nameI18n: PluginI18nText = PluginI18nText(),
    val description: String = "",
    val descriptionI18n: PluginI18nText = PluginI18nText(),
    val icon: String = "puzzle",
    val category: String = "productivity",
    val version: String = "1.0.0",
    val author: String = "",
    val experimental: Boolean = false,
    val thirdParty: Boolean = false,
    val removable: Boolean = true,
    val enabled: Boolean = true,
    val available: Boolean = true,
    val running: Boolean = false,
    val hasUi: Boolean = false,
    val source: String = "marketplace",
    val capabilities: List<String> = emptyList(),
    val permissions: List<String> = emptyList(),
    val config: JsonObject = JsonObject(emptyMap()),
    val updatedAtMs: Long = 0L,
    val createdAtMs: Long = 0L
)

@Serializable
data class PluginRuntimeWorkbenchTab(
    val id: String = "",
    val pluginId: String = "",
    val pluginName: PluginI18nText = PluginI18nText(),
    val title: PluginI18nText = PluginI18nText(),
    val icon: String? = null,
    val renderMode: String = "iframe",
    val componentId: String? = null,
    val entryUrl: String? = null,
    val uiPath: String? = null,
    val keepAlive: Boolean = true,
    val order: Int = 100
) {
    fun resolvedBasePath(): String =
        uiPath?.takeIf { it.isNotBlank() }
            ?: entryUrl?.takeIf { it.isNotBlank() }
            ?: "/plugins/$pluginId/"
}

@Serializable
data class PluginRuntimeDeepLink(
    val pluginId: String = "",
    val pluginName: PluginI18nText = PluginI18nText(),
    val pathPrefix: String = "",
    val openMode: String = "panel",
    val workbenchTabId: String? = null,
    val title: PluginI18nText? = null,
    val icon: String? = null
)

@Serializable
data class PluginRuntimeResponse(
    val ok: Boolean = true,
    val themeTokens: Map<String, String> = emptyMap(),
    val slots: Map<String, List<PluginRuntimeSlotItem>> = emptyMap(),
    val workbenchTabs: List<PluginRuntimeWorkbenchTab> = emptyList(),
    val deepLinks: List<PluginRuntimeDeepLink> = emptyList(),
    val slashCommands: List<PluginRuntimeSlashCommand> = emptyList(),
    val tools: List<PluginRuntimeTool> = emptyList(),
    val plugins: List<InstalledPluginRecord> = emptyList()
)

fun PluginRuntimeResponse.normalizedWorkbenchTabs(): List<PluginRuntimeWorkbenchTab> {
    fun canonical(id: String): String = if (id == "coding-agents") "coding-workbench" else id
    val disabledSet = HashSet<String>()
    val enabledSet = HashSet<String>()
    for (p in plugins) {
        val cid = canonical(p.id)
        if (p.enabled) {
            enabledSet.add(p.id)
            enabledSet.add(cid)
        } else {
            disabledSet.add(p.id)
            disabledSet.add(cid)
        }
    }

    val rawTabs: List<PluginRuntimeWorkbenchTab> = if (workbenchTabs.isNotEmpty()) {
        workbenchTabs.filter { tab ->
            val cid = canonical(tab.pluginId)
            tab.id.isNotBlank() && tab.pluginId.isNotBlank() &&
                tab.pluginId !in disabledSet && cid !in disabledSet
        }.map { tab ->
            val path = tab.uiPath?.takeIf { it.isNotBlank() } ?: tab.entryUrl
            tab.copy(uiPath = path, entryUrl = tab.entryUrl ?: path)
        }
    } else {
        buildList {
            if ("agy-remote" in enabledSet) {
                add(
                    PluginRuntimeWorkbenchTab(
                        id = "agy-remote",
                        pluginId = "agy-remote",
                        pluginName = PluginI18nText(zh = "Antigravity 远程", en = "Antigravity Remote"),
                        title = PluginI18nText(zh = "Antigravity 远程", en = "Antigravity Remote"),
                        icon = "monitor",
                        renderMode = "iframe",
                        entryUrl = "/plugins/agy-remote/",
                        uiPath = "/plugins/agy-remote/",
                        keepAlive = true,
                        order = 10
                    )
                )
                add(
                    PluginRuntimeWorkbenchTab(
                        id = "agy-lan-ports",
                        pluginId = "agy-remote",
                        pluginName = PluginI18nText(zh = "本地端口预览", en = "Local Port Preview"),
                        title = PluginI18nText(zh = "本地端口预览", en = "Local Port Preview"),
                        icon = "globe",
                        renderMode = "ports-grid",
                        keepAlive = true,
                        order = 30
                    )
                )
            }
            if ("coding-workbench" in enabledSet) {
                add(
                    PluginRuntimeWorkbenchTab(
                        id = "coding-workbench",
                        pluginId = "coding-workbench",
                        pluginName = PluginI18nText(zh = "编码工作台", en = "Coding Workbench"),
                        title = PluginI18nText(zh = "编码工作台", en = "Coding Workbench"),
                        icon = "terminal",
                        renderMode = "native-component",
                        componentId = "coding-workbench",
                        keepAlive = true,
                        order = 20
                    )
                )
            }
        }
    }

    return rawTabs.sortedWith(compareBy<PluginRuntimeWorkbenchTab> { it.order }.thenBy { it.id })
}

// ---- AGY Remote & Coding Workbench DTOs ----

@Serializable
data class AgyCaffeinateStatus(
    val enabled: Boolean = false,
    val pid: Int? = null,
    val since: Long? = null
)

@Serializable
data class AgyMachineInfo(
    val machineId: String = "",
    val label: String = "",
    val platform: String = "",
    val hubOnline: Boolean = false,
    val hubPort: Int? = null,
    val caffeinate: AgyCaffeinateStatus = AgyCaffeinateStatus()
)

@Serializable
data class AgyLanPortItem(
    val port: Int = 0,
    val title: String? = null,
    val label: String? = null,
    val process: String? = null,
    val command: String? = null,
    val url: String? = null
)

@Serializable
data class WorkbenchProxyMachineInfo(
    val machineId: String = "",
    val label: String = "",
    val platform: String = "",
    val hubOnline: Boolean = true,
    val runningCount: Int = 0,
    val waitingCount: Int = 0,
    val transport: String = "tunnel"
)

@Serializable
data class WorkbenchMachineInfo(
    val machineId: String = "",
    val label: String = "",
    val platform: String = "",
    val source: String = "host",
    val online: Boolean = true
)

@Serializable
data class WorkbenchModelOption(
    val id: String = "",
    val name: String = "",
    val isDefault: Boolean = false
)

@Serializable
data class WorkbenchEngineInfo(
    val id: String = "",
    val name: String = "",
    val available: Boolean = false,
    val executable: String? = null,
    val defaultModel: String? = null,
    val defaultEffort: String? = null,
    val models: List<WorkbenchModelOption> = emptyList()
)

@Serializable
data class WorkbenchProject(
    val id: String = "",
    val name: String = "",
    val path: String = "",
    val isGitRepo: Boolean = false,
    val branch: String? = null,
    val addedAt: Long = 0L
)

@Serializable
data class WorkbenchItem(
    val id: String = "",
    val kind: String = "system",
    val text: String = "",
    val title: String? = null,
    val status: String? = null,
    val command: String? = null,
    val exitCode: Int? = null,
    val approvalId: String? = null,
    val approvalDecision: String? = null,
    val createdAt: Long = 0L
)

@Serializable
data class WorkbenchApprovalRequest(
    val id: String = "",
    val threadId: String = "",
    val kind: String = "command",
    val title: String = "",
    val detail: String = "",
    val command: String? = null,
    val filePath: String? = null,
    val cwd: String? = null,
    val createdAt: Long = 0L
)

@Serializable
data class WorkbenchThread(
    val id: String = "",
    val projectId: String = "",
    val title: String = "",
    val cwd: String = "",
    val worktreePath: String? = null,
    val branch: String? = null,
    val engine: String = "codex",
    val model: String? = null,
    val effort: String? = null,
    val permissionMode: String = "acceptEdits",
    val externalSessionId: String? = null,
    val status: String = "idle",
    val items: List<WorkbenchItem> = emptyList(),
    val pendingApprovals: List<WorkbenchApprovalRequest> = emptyList(),
    val createdAt: Long = 0L,
    val updatedAt: Long = 0L
)

@Serializable
data class WorkbenchDiffFile(
    val path: String = "",
    val status: String = "M",
    val additions: Int = 0,
    val deletions: Int = 0,
    val patch: String = ""
)

@Serializable
data class WorkbenchSnapshot(
    val ok: Boolean = true,
    val machineId: String? = null,
    val engines: List<WorkbenchEngineInfo> = emptyList(),
    val projects: List<WorkbenchProject> = emptyList(),
    val threads: List<WorkbenchThread> = emptyList()
)

@Serializable
data class WorkbenchEvent(
    val type: String = "",
    val threadId: String = "",
    val thread: JsonObject? = null,
    val item: WorkbenchItem? = null,
    val itemId: String? = null,
    val delta: String? = null,
    val approval: WorkbenchApprovalRequest? = null,
    val approvalId: String? = null,
    val decision: String? = null,
    val status: String? = null,
    val error: String? = null
)

@Serializable
data class WorkbenchBrowseEntry(
    val name: String = "",
    val path: String = "",
    val isGitRepo: Boolean = false
)

@Serializable
data class WorkbenchBrowseResult(
    val ok: Boolean = true,
    val path: String = "",
    val parent: String = "",
    val entries: List<WorkbenchBrowseEntry> = emptyList()
)

@Serializable
data class MarketplacePluginItem(
    val id: String = "",
    val name: PluginI18nText = PluginI18nText(),
    val description: PluginI18nText = PluginI18nText(),
    val version: String = "1.0.0",
    val author: String = "",
    val icon: String = "puzzle",
    val category: String = "productivity",
    val builtin: Boolean = false,
    val installed: Boolean = false,
    val enabled: Boolean = false,
    val machineId: String? = null,
    val experimental: Boolean = false,
    val permissions: List<String> = emptyList(),
    val config: JsonObject = JsonObject(emptyMap()),
    val configSchema: List<PluginConfigField> = emptyList(),
    val hasUi: Boolean = false,
    val tools: List<PluginToolDef> = emptyList(),
    val slashCommands: List<PluginSlashCommandDef> = emptyList(),
    val slots: List<PluginSlotDef> = emptyList(),
    val themeTokens: Map<String, String> = emptyMap()
)

@Serializable
data class PluginRegistryItem(
    val url: String = "",
    val name: String = ""
)

@Serializable
data class PluginMarketplaceResponse(
    val ok: Boolean = true,
    val items: List<MarketplacePluginItem> = emptyList(),
    val registries: List<PluginRegistryItem> = emptyList(),
    val categories: List<String> = listOf("all", "ui", "productivity", "development", "automation", "ai")
)

@Serializable
data class PluginMutationResponse(
    val ok: Boolean = true,
    val id: String = "",
    val enabled: Boolean? = null,
    val plugin: InstalledPluginRecord? = null
)

@Serializable
data class PluginActionOpenWorkbenchTab(
    val tabId: String = "",
    val pluginId: String? = null,
    val machineId: String? = null,
    val conversationId: String? = null,
    val prompt: String? = null,
    val handoffId: String? = null
)

@Serializable
data class PluginActionResult(
    val ok: Boolean = true,
    val toast: PluginI18nText? = null,
    val insertText: String? = null,
    val openPanelUrl: String? = null,
    val openWorkbenchTab: PluginActionOpenWorkbenchTab? = null,
    val widget: JsonObject? = null,
    val data: JsonElement? = null
)

// ---- Free / Local Model Presets & Quick-Connect ----

@Serializable
data class FreeModelPreset(
    val id: String = "",
    val name: String = "",
    val apiFormat: String = "openai",
    val baseUrl: String = "",
    val requiresKey: Boolean = true,
    val models: List<String> = emptyList(),
    val badge: String = "",
    val description: String = "",
    val descriptionZh: String = "",
    val docsUrl: String = ""
)

@Serializable
data class FreeModelPresetsResponse(
    val ok: Boolean = true,
    val presets: List<FreeModelPreset> = emptyList()
)

@Serializable
data class QuickConnectResponse(
    val ok: Boolean = true,
    val presetId: String = "",
    val providerId: String = "",
    val profileId: String = "",
    val profileIds: List<String> = emptyList(),
    val defaultRouteChanged: Boolean = false,
    val config: ModelConfigPublic? = null,
    val configured: Boolean = false
)

// ---- Webhooks Manager ----

@Serializable
data class WebhookRecord(
    val id: String = "",
    val agentId: String? = null,
    val automationId: String? = null,
    val name: String = "",
    val direction: String = "both",
    val targetUrl: String = "",
    val events: List<String> = emptyList(),
    val enabled: Boolean = true,
    val inboundUrl: String = "",
    val lastDeliveryAtMs: Long? = null,
    val lastStatus: Int? = null,
    val createdAtMs: Long = 0L
)

@Serializable
data class WebhooksListResponse(
    val ok: Boolean = true,
    val webhooks: List<WebhookRecord> = emptyList()
)

@Serializable
data class WebhookCreateResponse(
    val ok: Boolean = true,
    val id: String = "",
    val secret: String = "",
    val webhook: WebhookRecord? = null
)

@Serializable
data class WebhookUpdateResponse(
    val ok: Boolean = true,
    val id: String = "",
    val webhook: WebhookRecord? = null
)

@Serializable
data class WebhookDeliveryResult(
    val id: String = "",
    val webhookId: String = "",
    val statusCode: Int? = null,
    val ok: Boolean = false,
    val latencyMs: Long? = null,
    val error: String? = null
)

@Serializable
data class WebhookTestResponse(
    val ok: Boolean = false,
    val delivery: WebhookDeliveryResult? = null
)

@Serializable
data class WebhookDeliveryLog(
    val id: String = "",
    val webhookId: String = "",
    val automationId: String? = null,
    val statusCode: Int = 0,
    val ok: Boolean = false,
    val sourceIp: String? = null,
    val signatureValid: Boolean? = null,
    val latencyMs: Long? = null,
    val error: String? = null,
    val payloadJson: String? = null,
    val receivedAtMs: Long = 0L
)

@Serializable
data class WebhookLogsResponse(
    val ok: Boolean = true,
    val logs: List<WebhookDeliveryLog> = emptyList()
)

@Serializable
data class BotToolPermissions(
    val agentId: String = "",
    val defaultLevel: String = "ask",
    val tools: Map<String, String> = emptyMap(),
    val connectors: Map<String, String> = emptyMap(),
    val updatedAtMs: Long? = null
)

@Serializable
data class BotToolPermissionsResponse(
    val ok: Boolean = true,
    val permissions: BotToolPermissions? = null,
    val agentId: String = "",
    val defaultLevel: String = "ask",
    val tools: Map<String, String> = emptyMap(),
    val connectors: Map<String, String> = emptyMap(),
    val updatedAtMs: Long? = null
) {
    fun resolve(fallbackAgentId: String = ""): BotToolPermissions {
        val nested = permissions
        return if (nested != null) {
            nested.copy(agentId = nested.agentId.ifBlank { fallbackAgentId })
        } else {
            BotToolPermissions(
                agentId = agentId.ifBlank { fallbackAgentId },
                defaultLevel = defaultLevel.ifBlank { "ask" },
                tools = tools,
                connectors = connectors,
                updatedAtMs = updatedAtMs
            )
        }
    }
}

@Serializable
data class AgentDraftData(
    val agentId: String = "",
    val text: String = "",
    val replyTo: String? = null,
    val updatedAtMs: Long? = null
)

@Serializable
data class AgentDraftResponse(
    val ok: Boolean = true,
    val agentId: String = "",
    val text: String = "",
    val replyTo: String? = null,
    val updatedAtMs: Long? = null,
    val draft: AgentDraftData? = null
) {
    fun resolvedText(): String = draft?.text?.takeIf { text.isBlank() } ?: text
    fun resolvedReplyTo(): String? = replyTo ?: draft?.replyTo
    fun resolvedUpdatedAtMs(): Long? = updatedAtMs ?: draft?.updatedAtMs
}

// ---- Wave 5 Deep Parity DTOs ----

@Serializable
data class AutomationRunsPage(
    val ok: Boolean = true,
    val runs: List<RoutineRunRecord> = emptyList(),
    val nextCursor: String? = null
)

@Serializable
data class UnifiedLibraryItem(
    val id: String = "",
    val kind: String = "file", // all | file | doc | canvas | link | page
    val agentId: String = "",
    val title: String = "",
    val subtitle: String? = null,
    val pinned: Boolean = false,
    val mimeType: String? = null,
    val sizeBytes: Long? = null,
    val url: String? = null,
    val createdAtMs: Long = 0L,
    val updatedAtMs: Long = 0L
)

@Serializable
data class UnifiedLibraryResponse(
    val ok: Boolean = true,
    val items: List<UnifiedLibraryItem> = emptyList(),
    val counts: Map<String, Int> = emptyMap(),
    val nextCursor: String? = null
)

@Serializable
data class LibraryLinkItem(
    val id: String = "",
    val agentId: String = "",
    val url: String = "",
    val title: String = "",
    val description: String = "",
    val hostname: String = "",
    val siteName: String = "",
    val faviconDataUrl: String? = null,
    val imageDataUrl: String? = null,
    val sourceEntryId: String? = null,
    val createdAtMs: Long = 0L
)

@Serializable
data class LibraryLinksResponse(
    val ok: Boolean = true,
    val links: List<LibraryLinkItem> = emptyList(),
    val nextCursor: String? = null
)

@Serializable
data class LibraryPageItem(
    val id: String = "",
    val agentId: String = "",
    val slug: String = "",
    val title: String = "",
    val content: String = "",
    val public: Boolean = false,
    val publicUrl: String? = null,
    val createdAtMs: Long = 0L,
    val updatedAtMs: Long = 0L
)

@Serializable
data class LibraryPagesResponse(
    val ok: Boolean = true,
    val pages: List<LibraryPageItem> = emptyList(),
    val nextCursor: String? = null
)

@Serializable
data class CanvasItem(
    val id: String = "",
    val agentId: String = "",
    val title: String = "",
    val html: String = "",
    val visibility: String = "private", // private | public
    val appUrl: String? = null,
    val publicUrl: String? = null,
    val createdAtMs: Long = 0L,
    val updatedAtMs: Long = 0L
)

@Serializable
data class CanvasEnvelope(
    val ok: Boolean = true,
    val canvas: CanvasItem? = null
)

@Serializable
data class CanvasesListResponse(
    val canvases: List<CanvasItem> = emptyList(),
    val total: Int = 0,
    val nextCursor: String? = null
)

@Serializable
data class SkillDiffResponse(
    val ok: Boolean = true,
    val skillId: String = "",
    val fromVersion: Int = 0,
    val toVersion: Int = 1,
    val fromContent: String = "",
    val toContent: String = "",
    val diffUnified: String = ""
)

@Serializable
data class SkillReviewItem(
    val id: String = "",
    val skillId: String? = null,
    val agentId: String = "",
    val skillName: String = "",
    val description: String = "",
    val proposedContent: String = "",
    val previousContent: String = "",
    val reason: String = "",
    val authorType: String = "agent",
    val turnId: String? = null,
    val status: String = "pending",
    val createdAtMs: Long = 0L,
    val resolvedAtMs: Long? = null
)

@Serializable
data class SkillReviewsResponse(
    val ok: Boolean = true,
    val reviews: List<SkillReviewItem> = emptyList()
)

@Serializable
data class TemplateSkillSpec(
    val name: String = "",
    val description: String = "",
    val content: String = ""
)

@Serializable
data class TemplateAutomationSpec(
    val name: String = "",
    val prompt: String = "",
    val triggerType: String = "cron",
    val cron: String? = null,
    val timeZone: String? = null
)

@Serializable
data class BotTemplateItem(
    val id: String = "",
    val shareId: String? = null,
    val name: String = "",
    val title: String = "",
    val description: String = "",
    val avatarStyle: String? = null,
    val avatarShape: String? = null,
    val avatarColor: String? = null,
    val instructions: String = "",
    val skills: List<TemplateSkillSpec> = emptyList(),
    val connectors: List<String> = emptyList(),
    val automations: List<TemplateAutomationSpec> = emptyList(),
    val public: Boolean = false,
    val shareUrl: String? = null,
    val createdAtMs: Long = 0L,
    val updatedAtMs: Long = 0L
)

@Serializable
data class BotTemplatesResponse(
    val ok: Boolean = true,
    val templates: List<BotTemplateItem> = emptyList()
)

@Serializable
data class BotTemplateExportResponse(
    val ok: Boolean = true,
    val template: BotTemplateItem? = null,
    val shareUrl: String? = null
)

@Serializable
data class TrayItem(
    val id: String = "",
    val agentId: String? = null,
    val category: String = "system",
    val severity: String = "warning", // info | warning | error
    val kind: String = "system",
    val title: String = "",
    val body: String = "",
    val resourceId: String? = null,
    val actionLabel: String? = null,
    val deepLink: String? = null,
    val dismissed: Boolean = false,
    val createdAtMs: Long = 0L
)

@Serializable
data class TraysResponse(
    val ok: Boolean = true,
    val trays: List<TrayItem> = emptyList()
)

@Serializable
data class ThreadSummaryItem(
    val rootEntryId: String = "",
    val agentId: String = "",
    val agentName: String = "",
    val rootPreview: String = "",
    val replyCount: Int = 0,
    val unreadCount: Int = 0,
    val lastReplyAtMs: Long = 0L
)

@Serializable
data class ThreadsResponse(
    val ok: Boolean = true,
    val threads: List<ThreadSummaryItem> = emptyList()
)

@Serializable
data class VaultSecretItem(
    val id: String = "",
    val name: String = "",
    val scope: String = "global", // global | agent
    val agentId: String? = null,
    val envVarName: String? = null,
    val description: String = "",
    val hasValue: Boolean = true,
    val createdAtMs: Long = 0L,
    val updatedAtMs: Long = 0L
)

@Serializable
data class VaultSecretsResponse(
    val ok: Boolean = true,
    val secrets: List<VaultSecretItem> = emptyList()
)

@Serializable
data class VaultSecretRevealResponse(
    val ok: Boolean = true,
    val secret: VaultSecretItem? = null,
    val value: String = ""
)

@Serializable
data class VoiceTransferResponse(
    val ok: Boolean = true,
    val callId: String = "",
    val fromAgentId: String = "",
    val toAgentId: String = "",
    val toAgentName: String = "",
    val handoffGreeting: String? = null
)

@Serializable
data class RemoteComponentUpdateInfo(
    val currentVersion: String = "-",
    val latestVersion: String? = null,
    val updateAvailable: Boolean = false,
    val releaseNotes: String? = null
)

@Serializable
data class RemoteComputerUpdateInfo(
    val id: String = "",
    val label: String? = null,
    val hostname: String? = null,
    val platform: String = "",
    val normalizedPlatform: String? = null,
    val online: Boolean = false,
    val appVersion: String? = null,
    val latestVersion: String? = null,
    val updateAvailable: Boolean = false,
    val updateState: String = "idle",
    val updateProgress: Int = 0,
    val updateError: String? = null
)

@Serializable
data class AdminUpdatesOverviewResponse(
    val ok: Boolean = true,
    val canEdit: Boolean = false,
    val host: RemoteComponentUpdateInfo = RemoteComponentUpdateInfo(),
    val web: RemoteComponentUpdateInfo = RemoteComponentUpdateInfo(),
    val computers: List<RemoteComputerUpdateInfo> = emptyList()
)

@Serializable
data class RemoteUpdateActionResponse(
    val ok: Boolean = true,
    val version: String? = null,
    val previousVersion: String? = null,
    val message: String? = null,
    val restarting: Boolean = false
)

@Serializable
data class SessionProjectionStatus(
    val isRunning: Boolean = false
)

@Serializable
data class SessionProjectionPlan(
    val status: String? = null,
    val title: String? = null
)

@Serializable
data class SessionProjectionGoal(
    val status: String? = null,
    val objective: String? = null,
    val roundsCompleted: Int? = null,
    val maxRounds: Int? = null
)

@Serializable
data class SessionProjectionVerification(
    val passed: Boolean = false,
    val atMs: Long? = null
)

@Serializable
data class SessionProjectionWorkingState(
    val touchedFiles: List<JsonElement> = emptyList(),
    val verifications: List<SessionProjectionVerification> = emptyList()
)

@Serializable
data class SessionProjectionSubagent(
    val id: String = "",
    val title: String? = null,
    val prompt: String? = null,
    val status: String? = null,
    val model: String? = null,
    val currentActivity: String? = null,
    val stepsCompleted: Int? = null,
    val startedAtMs: Long? = null
)

@Serializable
data class SessionProjectionBackgroundJob(
    val jobId: String = "",
    val command: String? = null,
    val label: String? = null,
    val waitingFor: String? = null,
    val status: String? = null,
    val startedAtMs: Long? = null
)

@Serializable
data class SessionProjection(
    val version: Int = 1,
    val agentId: String = "",
    val generatedAtMs: Long? = null,
    val status: SessionProjectionStatus = SessionProjectionStatus(),
    val plan: SessionProjectionPlan? = null,
    val goal: SessionProjectionGoal? = null,
    val workingState: SessionProjectionWorkingState? = null,
    val activeSubagents: List<SessionProjectionSubagent> = emptyList(),
    val backgroundJobs: List<SessionProjectionBackgroundJob> = emptyList(),
    val pendingApprovalsCount: Int = 0,
    val fileSnapshotsCount: Int = 0
)

@Serializable
data class SessionProjectionEnvelope(
    val ok: Boolean = false,
    val projection: SessionProjection? = null
)
