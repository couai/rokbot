package dev.rokbot.app.data.remote

import android.util.Log
import dev.rokbot.app.data.model.ActiveProgress
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.model.BoxDiskPressure
import dev.rokbot.app.data.model.EntryAgentRef
import dev.rokbot.app.data.model.EntryAuthor
import dev.rokbot.app.data.model.HostSettings
import dev.rokbot.app.data.model.LastEntry
import dev.rokbot.app.data.model.NotificationItem
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.model.TranscriptWindowResponse
import dev.rokbot.app.data.model.VoiceCallRecord
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.decodeFromJsonElement
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull

data class SseFrame(
    val id: String? = null,
    val event: String? = null,
    val data: String = ""
)

sealed interface SseParserOutput {
    data class Frame(val frame: SseFrame) : SseParserOutput
    data class Retry(val retryMs: Long) : SseParserOutput
    data class Comment(val text: String) : SseParserOutput
}

class SseLineParser {
    private var currentId: String? = null
    private var currentEvent: String? = null
    private val dataLines = mutableListOf<String>()

    fun feedLine(rawLine: String): SseParserOutput? {
        val line = rawLine.trimEnd('\r')
        if (line.isEmpty()) {
            return dispatchFrame()
        }
        if (line.startsWith(':')) {
            return SseParserOutput.Comment(line.drop(1).trim())
        }
        val colonIdx = line.indexOf(':')
        val field = if (colonIdx >= 0) line.substring(0, colonIdx) else line
        val rawValue = if (colonIdx >= 0) line.substring(colonIdx + 1) else ""
        val value = if (rawValue.startsWith(' ')) rawValue.substring(1) else rawValue

        return when (field) {
            "id" -> {
                if (!value.contains('\u0000')) {
                    currentId = value
                }
                null
            }
            "event" -> {
                currentEvent = value
                null
            }
            "data" -> {
                dataLines.add(value)
                null
            }
            "retry" -> {
                val ms = value.toLongOrNull()
                if (ms != null && ms >= 0L) SseParserOutput.Retry(ms) else null
            }
            else -> null
        }
    }

    fun flush(): SseParserOutput? = dispatchFrame()

    private fun dispatchFrame(): SseParserOutput.Frame? {
        if (dataLines.isEmpty()) {
            currentEvent = null
            return null
        }
        val frame = SseParserOutput.Frame(
            SseFrame(
                id = currentId,
                event = currentEvent,
                data = dataLines.joinToString("\n")
            )
        )
        dataLines.clear()
        currentEvent = null
        return frame
    }
}

sealed interface HostEvent {
    data class AgentsReplaced(val agents: List<AgentSummary>, val activeAgentId: String?) : HostEvent
    data class AgentUpserted(val agent: AgentSummary, val activeAgentId: String?) : HostEvent
    data class AgentDeleted(val id: String) : HostEvent
    data class TranscriptAppended(val agentId: String, val entry: TranscriptEntry) : HostEvent
    data class TranscriptUpdated(val agentId: String, val entry: TranscriptEntry) : HostEvent
    data class TranscriptSnapshot(
        val agentId: String,
        val entries: List<TranscriptEntry>,
        val nextBeforeSeq: Long? = null
    ) : HostEvent
    data class TranscriptRemoved(val agentId: String, val entryIds: List<String>) : HostEvent
    data class HostSettingsChanged(val fields: List<String>, val fullSettings: HostSettings?) : HostEvent
    data class DiskPressureChanged(val pressure: BoxDiskPressure?) : HostEvent
    data class ReasoningDelta(val agentId: String, val entryId: String, val delta: String) : HostEvent
    data class TaskProgressUpdated(val agentId: String, val progress: ActiveProgress?) : HostEvent
    data class ModelConfigChanged(val revision: String?, val updatedAt: String?, val changedAgentId: String?) : HostEvent
    data class AppUpdateAvailable(
        val platform: String?,
        val versionName: String?,
        val versionCode: Long?,
        val downloadUrl: String?,
        val releaseNotes: String?,
        val releaseNotesZh: String? = null,
        val releaseNotesEn: String? = null
    ) : HostEvent
    data class ActivityInboxChanged(val action: String?, val itemId: String?, val agentId: String?) : HostEvent
    data class VoiceCallNudge(
        val agentId: String,
        val callId: String?,
        val reason: String?,
        val label: String?
    ) : HostEvent
    data class IncomingVoiceCall(
        val action: String,
        val callId: String,
        val agentId: String,
        val agentName: String?,
        val agentTitle: String?,
        val avatarColor: String?,
        val avatarShape: String?,
        val avatarStyle: String?,
        val avatarUrl: String?,
        val reason: String?,
        val openingLine: String?,
        val urgent: Boolean,
        val createdAtMs: Long,
        val expiresAtMs: Long
    ) : HostEvent
    data class InvalidateChannel(val channel: String, val agentId: String?) : HostEvent
    data class VoiceTransferred(
        val callId: String,
        val fromAgentId: String,
        val toAgentId: String,
        val toAgentName: String,
        val handoffGreeting: String?
    ) : HostEvent
    data class NotificationReceived(val notification: NotificationItem) : HostEvent
    data class Unknown(val channel: String, val payload: JsonElement?) : HostEvent
}

object HostEventDecoder {
    val json = Json {
        ignoreUnknownKeys = true
        coerceInputValues = true
        isLenient = true
        explicitNulls = false
    }

    fun decodeAgentSummaryLenient(element: JsonElement): AgentSummary? {
        runCatching { json.decodeFromJsonElement<AgentSummary>(element) }.getOrNull()?.let { return it }
        val obj = element as? JsonObject ?: return null
        val id = obj["id"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
        if (id.isEmpty()) return null
        Log.w("HostEventDecoder", "Falling back to lenient AgentSummary decoding for agentId=$id")
        fun str(key: String): String? =
            (obj[key] as? JsonPrimitive)?.contentOrNull?.trim()?.takeIf { it.isNotEmpty() && !it.equals("null", true) }
        fun lng(key: String): Long? =
            (obj[key] as? JsonPrimitive)?.let { it.longOrNull ?: it.doubleOrNull?.toLong() ?: it.contentOrNull?.toLongOrNull() }
        fun bool(key: String): Boolean? =
            (obj[key] as? JsonPrimitive)?.let { p ->
                p.booleanOrNull ?: when (p.contentOrNull?.trim()?.lowercase()) {
                    "1", "true", "yes" -> true
                    "0", "false", "no", "" -> false
                    else -> null
                }
            }
        val memberIds = (obj["memberIds"] as? JsonArray)?.mapNotNull {
            (it as? JsonPrimitive)?.contentOrNull?.takeIf { s -> s.isNotBlank() }
        } ?: emptyList()
        val lastEntry = obj["lastEntry"]?.let {
            runCatching { json.decodeFromJsonElement<LastEntry>(it) }.getOrNull()
        }
        val activeProgress = obj["activeProgress"]?.let {
            runCatching { json.decodeFromJsonElement<ActiveProgress>(it) }.getOrNull()
        }
        val awaiting = obj["awaitingUserResponse"]?.takeUnless { it is JsonNull }
        return AgentSummary(
            id = id,
            name = str("name") ?: id,
            title = str("title") ?: "",
            description = str("description") ?: "",
            role = str("role") ?: "assistant",
            avatarUrl = str("avatarUrl"),
            avatarDataUrl = str("avatarDataUrl"),
            avatarVersion = str("avatarVersion"),
            avatarShape = str("avatarShape") ?: "circle",
            avatarColor = str("avatarColor") ?: "",
            avatarStyle = str("avatarStyle"),
            createdAt = lng("createdAt") ?: lng("createdAtMs") ?: 0L,
            createdAtMs = lng("createdAtMs") ?: lng("createdAt") ?: 0L,
            updatedAt = lng("updatedAt") ?: lng("updatedAtMs") ?: 0L,
            updatedAtMs = lng("updatedAtMs") ?: lng("updatedAt") ?: 0L,
            isActive = bool("isActive") ?: false,
            isRunning = bool("isRunning") ?: false,
            isComposingMessage = bool("isComposingMessage") ?: false,
            lastEntry = lastEntry,
            lastMessageId = str("lastMessageId"),
            lastMessagePreview = str("lastMessagePreview"),
            lastMessagePreviewSource = str("lastMessagePreviewSource"),
            lastMessageAuthorId = str("lastMessageAuthorId"),
            newestEntryId = str("newestEntryId"),
            hasUnread = bool("hasUnread") ?: false,
            unreadCount = lng("unreadCount")?.toInt() ?: 0,
            lastViewedAt = lng("lastViewedAt") ?: 0L,
            lastActivityAt = lng("lastActivityAt") ?: 0L,
            awaitingUserResponse = awaiting,
            notificationsEnabled = bool("notificationsEnabled") ?: true,
            notifyOnUpdatesEnabled = bool("notifyOnUpdatesEnabled") ?: true,
            isHiddenFromSidebar = bool("isHiddenFromSidebar") ?: false,
            origin = str("origin") ?: "user",
            isGroup = bool("isGroup") ?: false,
            memberIds = memberIds,
            lastMessageAt = lng("lastMessageAt"),
            activeProgress = activeProgress,
            isMain = bool("isMain") ?: false
        )
    }

    fun decodeEventFrame(frame: SseFrame): HostEvent? {
        if (frame.data.isBlank()) return null
        val root = runCatching { json.parseToJsonElement(frame.data).jsonObject }.getOrNull() ?: return null
        val channel = root["channel"]?.jsonPrimitive?.contentOrNull ?: frame.event ?: return null
        val payload = root["payload"]

        return when (channel) {
            "agents" -> {
                val obj = payload as? JsonObject ?: return null
                val list = (obj["agents"] as? JsonArray)?.mapNotNull { decodeAgentSummaryLenient(it) } ?: emptyList()
                val activeId = obj["activeAgentId"]?.jsonPrimitive?.contentOrNull
                HostEvent.AgentsReplaced(list, activeId)
            }
            "agent-upserted" -> {
                val obj = payload as? JsonObject ?: return null
                val agentElem = obj["agent"] ?: return null
                val agent = decodeAgentSummaryLenient(agentElem) ?: return null
                val activeId = obj["activeAgentId"]?.jsonPrimitive?.contentOrNull
                HostEvent.AgentUpserted(agent, activeId)
            }
            "agent-deleted" -> {
                val obj = payload as? JsonObject ?: return null
                val id = obj["id"]?.jsonPrimitive?.contentOrNull ?: return null
                HostEvent.AgentDeleted(id)
            }
            "transcript" -> decodeTranscript(payload as? JsonObject ?: return null)
            "host-settings" -> {
                val obj = payload as? JsonObject ?: return null
                val fieldsArr = obj["fields"] as? JsonArray
                if (fieldsArr != null) {
                    val fields = fieldsArr.mapNotNull { it.jsonPrimitive.contentOrNull }
                    HostEvent.HostSettingsChanged(fields, null)
                } else {
                    val full = runCatching { json.decodeFromJsonElement<HostSettings>(obj) }.getOrNull()
                    HostEvent.HostSettingsChanged(emptyList(), full)
                }
            }
            "box-disk-pressure" -> {
                HostEvent.DiskPressureChanged(parseDiskPressurePayload(payload))
            }
            "reasoning" -> {
                val obj = payload as? JsonObject ?: return null
                val agentId = obj["agentId"]?.jsonPrimitive?.contentOrNull ?: return null
                val entryId = obj["entryId"]?.jsonPrimitive?.contentOrNull ?: return null
                val delta = obj["delta"]?.jsonPrimitive?.contentOrNull ?: ""
                HostEvent.ReasoningDelta(agentId, entryId, delta)
            }
            "task-progress" -> {
                val obj = payload as? JsonObject ?: return null
                val agentId = obj["agentId"]?.jsonPrimitive?.contentOrNull ?: return null
                val rawSnap = obj["snapshot"]
                val progressEl = when {
                    rawSnap is JsonObject && rawSnap.containsKey("activeProgress") -> rawSnap["activeProgress"]
                    rawSnap != null -> rawSnap
                    else -> obj["activeProgress"]
                }
                val snap = progressEl?.takeUnless { it is JsonNull }?.let {
                    runCatching { json.decodeFromJsonElement<ActiveProgress>(it) }.getOrNull()
                }
                HostEvent.TaskProgressUpdated(agentId, snap)
            }
            "model-config" -> {
                val obj = payload as? JsonObject
                val revision = obj?.get("revision")?.jsonPrimitive?.contentOrNull
                val updatedAt = obj?.get("updatedAt")?.jsonPrimitive?.contentOrNull
                val changedAgentId = obj?.get("changedAgentId")?.jsonPrimitive?.contentOrNull
                HostEvent.ModelConfigChanged(revision, updatedAt, changedAgentId)
            }
            "app-update" -> {
                val obj = payload as? JsonObject
                val platform = obj?.get("platform")?.jsonPrimitive?.contentOrNull
                val versionName = obj?.get("versionName")?.jsonPrimitive?.contentOrNull
                    ?: obj?.get("version")?.jsonPrimitive?.contentOrNull
                val versionCode = obj?.get("versionCode")?.jsonPrimitive?.longOrNull
                val downloadUrl = obj?.get("downloadUrl")?.jsonPrimitive?.contentOrNull
                    ?: obj?.get("apkUrl")?.jsonPrimitive?.contentOrNull
                    ?: obj?.get("url")?.jsonPrimitive?.contentOrNull
                val releaseNotes = obj?.get("releaseNotes")?.jsonPrimitive?.contentOrNull
                    ?: obj?.get("notes")?.jsonPrimitive?.contentOrNull
                val releaseNotesZh = obj?.get("releaseNotesZh")?.jsonPrimitive?.contentOrNull
                val releaseNotesEn = obj?.get("releaseNotesEn")?.jsonPrimitive?.contentOrNull
                HostEvent.AppUpdateAvailable(platform, versionName, versionCode, downloadUrl, releaseNotes, releaseNotesZh, releaseNotesEn)
            }
            "activity-inbox" -> {
                val obj = payload as? JsonObject
                val action = obj?.get("action")?.jsonPrimitive?.contentOrNull
                val itemId = obj?.get("itemId")?.jsonPrimitive?.contentOrNull
                val agentId = obj?.get("agentId")?.jsonPrimitive?.contentOrNull
                HostEvent.ActivityInboxChanged(action, itemId, agentId)
            }
            "voice-call-nudge" -> {
                val obj = payload as? JsonObject ?: return null
                val agentId = obj["agentId"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: return null
                val callId = obj["callId"]?.jsonPrimitive?.contentOrNull
                val reason = obj["reason"]?.jsonPrimitive?.contentOrNull
                val label = obj["label"]?.jsonPrimitive?.contentOrNull
                HostEvent.VoiceCallNudge(agentId, callId, reason, label)
            }
            "incoming-call" -> {
                val obj = payload as? JsonObject ?: return null
                val action = obj["action"]?.jsonPrimitive?.contentOrNull ?: return null
                val callId = obj["callId"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: return null
                val agentId = obj["agentId"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() } ?: return null
                val nowMs = System.currentTimeMillis()
                HostEvent.IncomingVoiceCall(
                    action = action,
                    callId = callId,
                    agentId = agentId,
                    agentName = obj["agentName"]?.jsonPrimitive?.contentOrNull,
                    agentTitle = obj["agentTitle"]?.jsonPrimitive?.contentOrNull,
                    avatarColor = obj["avatarColor"]?.jsonPrimitive?.contentOrNull,
                    avatarShape = obj["avatarShape"]?.jsonPrimitive?.contentOrNull,
                    avatarStyle = obj["avatarStyle"]?.jsonPrimitive?.contentOrNull,
                    avatarUrl = obj["avatarUrl"]?.jsonPrimitive?.contentOrNull,
                    reason = obj["reason"]?.jsonPrimitive?.contentOrNull,
                    openingLine = obj["openingLine"]?.jsonPrimitive?.contentOrNull,
                    urgent = obj["urgent"]?.jsonPrimitive?.booleanOrNull ?: false,
                    createdAtMs = obj["createdAtMs"]?.jsonPrimitive?.longOrNull ?: nowMs,
                    expiresAtMs = obj["expiresAtMs"]?.jsonPrimitive?.longOrNull ?: (nowMs + 45_000L)
                )
            }
            "forever-box", "automations", "workflows", "outline", "todos", "mcp-servers", "mcp-auth", "tray", "skills-review", "main-agent" -> {
                val obj = payload as? JsonObject
                val agentId = obj?.get("agentId")?.jsonPrimitive?.contentOrNull
                HostEvent.InvalidateChannel(channel, agentId)
            }
            "voice.transferred", "voice-transfer" -> {
                val obj = payload as? JsonObject ?: return null
                val callId = obj["callId"]?.jsonPrimitive?.contentOrNull ?: return null
                val fromAgentId = obj["fromAgentId"]?.jsonPrimitive?.contentOrNull.orEmpty()
                val toAgentId = obj["toAgentId"]?.jsonPrimitive?.contentOrNull ?: return null
                val toAgentName = obj["toAgentName"]?.jsonPrimitive?.contentOrNull ?: toAgentId
                val handoffGreeting = obj["handoffGreeting"]?.jsonPrimitive?.contentOrNull
                HostEvent.VoiceTransferred(callId, fromAgentId, toAgentId, toAgentName, handoffGreeting)
            }
            else -> HostEvent.Unknown(channel, payload)
        }
    }

    fun extractTextFromJsonElement(elem: JsonElement?): String? {
        if (elem == null || elem is JsonNull) return null
        return when (elem) {
            is JsonPrimitive -> elem.contentOrNull?.takeIf { it.isNotEmpty() }
            is JsonArray -> {
                val parts = elem.mapNotNull { item ->
                    when (item) {
                        is JsonPrimitive -> item.contentOrNull?.takeIf { it.isNotEmpty() }
                        is JsonObject -> {
                            item["text"]?.jsonPrimitive?.contentOrNull
                                ?: item["content"]?.let { extractTextFromJsonElement(it) }
                                ?: item["value"]?.jsonPrimitive?.contentOrNull
                        }
                        else -> null
                    }
                }
                parts.joinToString("\n").takeIf { it.isNotBlank() }
            }
            is JsonObject -> {
                elem["text"]?.jsonPrimitive?.contentOrNull
                    ?: elem["content"]?.let { extractTextFromJsonElement(it) }
                    ?: elem["markdown"]?.jsonPrimitive?.contentOrNull
                    ?: elem["value"]?.jsonPrimitive?.contentOrNull
            }
        }
    }

    private fun parseTimestampMs(elem: JsonElement?): Long? {
        val p = elem as? JsonPrimitive ?: return null
        p.longOrNull?.let { return it }
        p.doubleOrNull?.let { return it.toLong() }
        val s = p.contentOrNull?.trim()?.takeIf { it.isNotEmpty() } ?: return null
        s.toLongOrNull()?.let { return it }
        return runCatching { java.time.Instant.parse(s).toEpochMilli() }.getOrNull()
    }

    fun decodeTranscriptEntryLenient(element: JsonElement, fallbackIndex: Int = 0): TranscriptEntry? {
        runCatching { json.decodeFromJsonElement<TranscriptEntry>(element) }.getOrNull()?.let { return it }
        val obj = element as? JsonObject ?: return null
        fun str(key: String): String? =
            (obj[key] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotEmpty() && !it.equals("null", true) }
        fun lng(key: String): Long? = parseTimestampMs(obj[key])
        fun bool(key: String): Boolean? =
            (obj[key] as? JsonPrimitive)?.let { p ->
                p.booleanOrNull ?: when (p.contentOrNull?.trim()?.lowercase()) {
                    "1", "true", "yes" -> true
                    "0", "false", "no" -> false
                    else -> null
                }
            }
        val seq = lng("seq") ?: lng("sequence") ?: 0L
        val id = str("id") ?: str("entryId") ?: str("messageId") ?: "entry-$fallbackIndex-$seq"
        val role = str("role")
        val contentStr = extractTextFromJsonElement(obj["content"])
        val textStr = extractTextFromJsonElement(obj["text"])
        val rawKind = str("kind") ?: str("type") ?: ""
        val inferredKind = if (rawKind.isBlank() && (!role.isNullOrBlank() || !contentStr.isNullOrBlank() || !textStr.isNullOrBlank())) {
            "message"
        } else {
            rawKind
        }
        Log.w("HostEventDecoder", "Falling back to lenient TranscriptEntry decoding for id=$id kind=$inferredKind")
        val errorStr = when (val errElem = obj["error"]) {
            is JsonPrimitive -> errElem.contentOrNull?.takeIf { it.isNotBlank() }
            is JsonObject -> {
                (errElem["message"] as? JsonPrimitive)?.contentOrNull
                    ?: (errElem["error"] as? JsonPrimitive)?.contentOrNull
                    ?: (errElem["detail"] as? JsonPrimitive)?.contentOrNull
                    ?: errElem.toString()
            }
            else -> null
        }
        val author = when (val a = obj["author"]) {
            is JsonObject -> runCatching { json.decodeFromJsonElement<EntryAuthor>(a) }.getOrNull()
            is JsonPrimitive -> a.contentOrNull?.takeIf { it.isNotBlank() }?.let { EntryAuthor(id = it, name = it) }
            else -> null
        }
        val toAgent = when (val t = obj["toAgent"]) {
            is JsonObject -> runCatching { json.decodeFromJsonElement<EntryAgentRef>(t) }.getOrNull()
            is JsonPrimitive -> t.contentOrNull?.takeIf { it.isNotBlank() }?.let { EntryAgentRef(id = it) }
            else -> null
        }
        val feedback = when (val f = obj["feedback"]) {
            is JsonPrimitive -> f.contentOrNull?.takeIf { it.isNotBlank() }
            is JsonObject -> (f["vote"] as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }
            else -> null
        }
        val messageObj = when (val m = obj["message"]) {
            is JsonObject -> m
            is JsonPrimitive -> m.contentOrNull?.takeIf { it.isNotBlank() }?.let {
                JsonObject(mapOf("text" to JsonPrimitive(it)))
            }
            else -> null
        }
        fun decodeAttachments(key: String): List<AttachmentRef>? {
            val arr = obj[key] as? JsonArray ?: return null
            val list = arr.mapNotNull { runCatching { json.decodeFromJsonElement<AttachmentRef>(it) }.getOrNull() }
            return list.takeIf { it.isNotEmpty() }
        }
        val reactions = (obj["reactions"] as? JsonObject)?.let { ro ->
            runCatching { json.decodeFromJsonElement<Map<String, List<String>>>(ro) }.getOrNull()
        }
        val call = obj["call"]?.let { runCatching { json.decodeFromJsonElement<VoiceCallRecord>(it) }.getOrNull() }
        val tsMs = lng("timestampMs") ?: lng("ts") ?: lng("timestamp") ?: 0L
        val createdMs = lng("createdAtMs") ?: lng("createdAt") ?: lng("created_at") ?: tsMs
        return TranscriptEntry(
            kind = inferredKind,
            id = id,
            seq = seq,
            timestampMs = tsMs,
            createdAtMs = createdMs,
            batchId = str("batchId"),
            clientNonce = str("clientNonce"),
            requestId = str("requestId"),
            branched = bool("branched"),
            author = author,
            replyTo = str("replyTo"),
            senderName = str("senderName"),
            role = role,
            content = contentStr,
            richText = obj["richText"],
            richTextSnake = obj["rich_text"],
            isStreaming = bool("isStreaming"),
            channel = str("channel"),
            fromAgent = obj["fromAgent"],
            toAgent = toAgent,
            message = messageObj,
            attachments = decodeAttachments("attachments"),
            selectedImages = decodeAttachments("selectedImages"),
            images = decodeAttachments("images"),
            media = decodeAttachments("media"),
            files = decodeAttachments("files"),
            streaming = bool("streaming"),
            respondedValue = obj["respondedValue"],
            widgetDismissed = bool("widgetDismissed"),
            formResolution = obj["formResolution"],
            credentialResolution = obj["credentialResolution"],
            filePath = str("file_path") ?: str("filePath"),
            fileName = str("file_name") ?: str("fileName"),
            mimeType = str("mimeType"),
            mimeTypeSnake = str("mime_type"),
            type = str("type"),
            sizeBytes = lng("sizeBytes") ?: lng("size_bytes"),
            durationMs = lng("durationMs") ?: lng("duration_ms"),
            transcript = str("transcript"),
            text = textStr,
            toolCallId = str("toolCallId"),
            name = str("name"),
            input = obj["input"],
            output = obj["output"],
            isError = bool("isError"),
            status = str("status"),
            summary = str("summary"),
            tokensBefore = lng("tokensBefore"),
            tokensAfter = lng("tokensAfter"),
            forced = bool("forced"),
            turnId = str("turnId"),
            error = errorStr,
            approvalType = str("approvalType"),
            title = str("title"),
            subtitle = str("subtitle"),
            detail = str("detail"),
            expiresAtMs = lng("expiresAtMs"),
            formType = str("formType"),
            prompt = str("prompt"),
            resolved = bool("resolved"),
            reason = str("reason"),
            target = str("target"),
            vncUrl = str("vncUrl"),
            subagentId = str("subagentId"),
            reactions = reactions,
            feedback = feedback,
            call = call,
            conversation = obj["conversation"] as? JsonObject,
            callId = str("callId"),
            startedAtMs = lng("startedAtMs"),
            endedAtMs = lng("endedAtMs"),
            ending = str("ending"),
            turns = obj["turns"],
            voiceMemo = bool("voice_memo") == true,
            voiceMemoCamel = bool("voiceMemo") == true,
            editedAtMs = lng("editedAtMs"),
            regeneratedFromEntryId = str("regeneratedFromEntryId"),
            replyCount = lng("replyCount")?.toInt() ?: 0,
            cardType = str("cardType"),
            data = obj["data"] as? JsonObject,
            card = obj["card"] as? JsonObject
        )
    }

    fun decodeTranscriptWindowLenient(raw: String): TranscriptWindowResponse {
        if (raw.isBlank()) return TranscriptWindowResponse()
        val root = runCatching { json.parseToJsonElement(raw) }.getOrNull() ?: return TranscriptWindowResponse()
        if (root is JsonArray) {
            val entries = root.mapIndexedNotNull { idx, elem -> decodeTranscriptEntryLenient(elem, idx) }
            return TranscriptWindowResponse(entries = entries)
        }
        val obj = root as? JsonObject ?: return TranscriptWindowResponse()
        val arr = (obj["entries"] as? JsonArray)
            ?: (obj["transcript"] as? JsonArray)
            ?: (obj["messages"] as? JsonArray)
            ?: (obj["items"] as? JsonArray)
            ?: JsonArray(emptyList())
        val entries = arr.mapIndexedNotNull { idx, elem -> decodeTranscriptEntryLenient(elem, idx) }
        val nextBefore = (obj["nextBeforeSeq"] as? JsonPrimitive)?.let { p ->
            p.longOrNull ?: p.doubleOrNull?.toLong() ?: p.contentOrNull?.toLongOrNull()
        }
        val threadCounts = (obj["threadCounts"] as? JsonObject)?.entries?.mapNotNull { (k, v) ->
            val n = (v as? JsonPrimitive)?.let { it.longOrNull?.toInt() ?: it.doubleOrNull?.toInt() ?: it.contentOrNull?.toIntOrNull() }
            if (n != null) k to n else null
        }?.toMap().orEmpty()
        val peerIds = (obj["cloudAgentPeerIds"] as? JsonArray)?.mapNotNull {
            (it as? JsonPrimitive)?.contentOrNull?.takeIf { s -> s.isNotBlank() }
        }.orEmpty()
        return TranscriptWindowResponse(
            entries = entries,
            nextBeforeSeq = nextBefore,
            threadCounts = threadCounts,
            cloudAgentPeerIds = peerIds
        )
    }

    private fun decodeTranscript(obj: JsonObject): HostEvent? {
        val type = obj["type"]?.jsonPrimitive?.contentOrNull ?: return null
        return when (type) {
            "appended" -> {
                val agentId = obj["agentId"]?.jsonPrimitive?.contentOrNull
                    ?: obj["activeAgentId"]?.jsonPrimitive?.contentOrNull
                    ?: return null
                val entry = decodeTranscriptEntryLenient(obj["entry"] ?: return null) ?: return null
                HostEvent.TranscriptAppended(agentId, entry)
            }
            "updated" -> {
                val agentId = obj["agentId"]?.jsonPrimitive?.contentOrNull
                    ?: obj["activeAgentId"]?.jsonPrimitive?.contentOrNull
                    ?: return null
                val entry = decodeTranscriptEntryLenient(obj["entry"] ?: return null) ?: return null
                HostEvent.TranscriptUpdated(agentId, entry)
            }
            "snapshot" -> {
                // Note API_CONTRACT §7.2: snapshot names its Bot in activeAgentId (or fallback agentId)
                val agentId = obj["activeAgentId"]?.jsonPrimitive?.contentOrNull
                    ?: obj["agentId"]?.jsonPrimitive?.contentOrNull
                    ?: return null
                val entries = obj["entries"]?.jsonArray?.mapIndexedNotNull { idx, elem ->
                    decodeTranscriptEntryLenient(elem, idx)
                } ?: emptyList()
                val nextBefore = (obj["nextBeforeSeq"] as? JsonPrimitive)?.let { p ->
                    p.longOrNull ?: p.doubleOrNull?.toLong() ?: p.contentOrNull?.toLongOrNull()
                }
                HostEvent.TranscriptSnapshot(agentId, entries, nextBefore)
            }
            "removed" -> {
                val agentId = obj["agentId"]?.jsonPrimitive?.contentOrNull ?: return null
                val entryIds = obj["entryIds"]?.jsonArray?.mapNotNull { it.jsonPrimitive.contentOrNull } ?: emptyList()
                HostEvent.TranscriptRemoved(agentId, entryIds)
            }
            else -> null
        }
    }

    fun decodeNotificationFrame(frame: SseFrame): NotificationItem? {
        if (frame.data.isBlank()) return null
        return runCatching { json.decodeFromString<NotificationItem>(frame.data) }.getOrNull()
    }

    fun parseDiskPressurePayload(payload: JsonElement?): BoxDiskPressure? {
        val obj = payload as? JsonObject ?: return null
        if (obj["active"]?.jsonPrimitive?.booleanOrNull == false) return null
        if (obj["isLow"]?.jsonPrimitive?.booleanOrNull == false) return null
        val level = (obj["level"] ?: obj["severity"] ?: obj["state"])
            ?.jsonPrimitive?.contentOrNull?.trim()?.lowercase()
            ?: return null
        if (level !in setOf("warn", "warning", "critical")) return null

        fun positiveBytes(key: String, multiplier: Long = 1L): Long {
            val raw = obj[key]?.jsonPrimitive?.doubleOrNull ?: obj[key]?.jsonPrimitive?.longOrNull?.toDouble() ?: return 0L
            if (!raw.isFinite() || raw <= 0.0) return 0L
            return (raw * multiplier).toLong().coerceAtLeast(0L)
        }

        val freeBytes = listOf(
            positiveBytes("freeBytes"),
            positiveBytes("availableBytes"),
            positiveBytes("diskFreeBytes"),
            positiveBytes("freeMb", 1024L * 1024L),
            positiveBytes("availableMb", 1024L * 1024L)
        ).firstOrNull { it > 0L } ?: 0L

        val totalBytes = listOf(
            positiveBytes("totalBytes"),
            positiveBytes("diskTotalBytes"),
            positiveBytes("totalMb", 1024L * 1024L)
        ).firstOrNull { it > 0L } ?: 0L

        if (freeBytes <= 0L && totalBytes <= 0L) return null
        return BoxDiskPressure(level = level, freeBytes = freeBytes, totalBytes = totalBytes)
    }
}
