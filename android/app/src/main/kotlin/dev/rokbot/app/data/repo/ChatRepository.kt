package dev.rokbot.app.data.repo

import android.content.Context
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.OpenableColumns
import android.webkit.CookieManager
import android.webkit.WebStorage
import androidx.compose.runtime.Immutable
import coil3.SingletonImageLoader
import dev.rokbot.app.RokBotApp
import dev.rokbot.app.RokBotStatusWidgetProvider
import dev.rokbot.app.widget.RokBotSmartWidgetUpdater
import dev.rokbot.app.widget.WidgetDeckContextDetector
import dev.rokbot.app.widget.WidgetDeckLocalBuilder
import dev.rokbot.app.widget.WidgetDeckRefreshScheduler
import dev.rokbot.app.widget.WidgetDeckSnapshot
import dev.rokbot.app.widget.WidgetDeckStore
import dev.rokbot.app.data.local.*
import dev.rokbot.app.data.model.*
import dev.rokbot.app.data.remote.*
import dev.rokbot.app.live.LiveActivityManager
import dev.rokbot.app.ui.chat.InlineFaviconCache
import dev.rokbot.app.ui.chat.VoiceMemoPlaybackEngine
import dev.rokbot.app.ui.chat.VoiceMemoTranscriptCache
import dev.rokbot.app.ui.chat.clearLinkPreviewCaches
import dev.rokbot.app.ui.chat.clearPreviewAndViewerCacheFiles
import dev.rokbot.app.ui.chat.clearVideoPosterMemoryCache
import dev.rokbot.app.ui.chat.clearVoiceCallDetailCache
import dev.rokbot.app.ui.components.clearAvatarDataUriByteCache
import dev.rokbot.app.ui.components.clearIdleAvatarRasterCache
import dev.rokbot.app.ui.theme.PluginThemeTokenBridge
import dev.rokbot.design.tokens.BotAvatarStyle
import dev.rokbot.nativeapp.AppContextHolder
import dev.rokbot.nativeapp.AppUpdater
import dev.rokbot.nativeapp.ConnectionHistory
import dev.rokbot.nativeapp.HostApiClient
import dev.rokbot.nativeapp.HostProfile
import dev.rokbot.nativeapp.Localize
import dev.rokbot.nativeapp.NotificationService
import dev.rokbot.nativeapp.PushManager
import dev.rokbot.nativeapp.RokBotAvatarManager
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.TailcatManager
import dev.rokbot.nativeapp.UiChrome
import dev.rokbot.nativeapp.ZoomImageView
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.serialization.encodeToString
import kotlinx.serialization.json.*
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.InputStream
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.time.Instant
import java.util.Locale
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.SSLException
import kotlin.math.min

internal const val FOREGROUND_OFFLINE_GRACE_MS = 8_000L
internal const val LONG_BACKGROUND_THRESHOLD_MS = 30_000L
internal const val SOCKET_STALE_BACKGROUND_THRESHOLD_MS = 5_000L
internal const val FOREGROUND_SYNC_INDICATOR_DELAY_MS = 350L
internal const val MAX_ROOM_CACHE_JSON_BYTES = 1_400_000

/**
 * Serializes a transcript tail into JSON bounded strictly below Android SQLite's ~2 MB CursorWindow
 * limit by dropping oldest entries first; returns null if even the newest single entry exceeds [maxUtf8Bytes].
 */
internal fun encodeBoundedTranscriptTailJson(
    tail: List<TranscriptEntry>,
    json: Json = HostEventDecoder.json,
    maxUtf8Bytes: Int = MAX_ROOM_CACHE_JSON_BYTES
): String? {
    if (tail.isEmpty()) return "[]"
    val full = json.encodeToString(tail)
    if (full.toByteArray(Charsets.UTF_8).size <= maxUtf8Bytes) {
        return full
    }
    var low = 1
    var high = tail.size - 1
    var bestJson: String? = null
    while (low <= high) {
        val mid = (low + high) ushr 1
        val candidate = json.encodeToString(tail.takeLast(mid))
        if (candidate.toByteArray(Charsets.UTF_8).size <= maxUtf8Bytes) {
            bestJson = candidate
            low = mid + 1
        } else {
            high = mid - 1
        }
    }
    return bestJson
}

internal fun buildBoundedHomeSnapshotEntity(
    hostId: String,
    agents: List<AgentSummary>,
    hostSettings: HostSettings,
    profileName: String?,
    profileAvatarUrl: String?,
    savedAt: Long,
    json: Json = HostEventDecoder.json,
    maxUtf8Bytes: Int = MAX_ROOM_CACHE_JSON_BYTES
): HomeSnapshotEntity? {
    val settingsJson = json.encodeToString(hostSettings)
    val settingsBytes = settingsJson.toByteArray(Charsets.UTF_8).size
    if (settingsBytes > maxUtf8Bytes) return null

    var agentsJson = json.encodeToString(agents)
    var agentsBytes = agentsJson.toByteArray(Charsets.UTF_8).size
    val avatarBytes = profileAvatarUrl?.toByteArray(Charsets.UTF_8)?.size ?: 0
    if (agentsBytes + settingsBytes + avatarBytes > maxUtf8Bytes) {
        agentsJson = json.encodeToString(agents.map { it.copy(avatarDataUrl = null) })
        agentsBytes = agentsJson.toByteArray(Charsets.UTF_8).size
    }
    if (agentsBytes + settingsBytes > maxUtf8Bytes) return null

    val boundedAvatar = profileAvatarUrl?.takeIf {
        agentsBytes + settingsBytes + avatarBytes <= maxUtf8Bytes
    }
    return HomeSnapshotEntity(
        hostId = hostId,
        agentsJson = agentsJson,
        hostSettingsJson = settingsJson,
        profileName = profileName,
        profileAvatarUrl = boundedAvatar,
        savedAt = savedAt
    )
}
internal val FOREGROUND_RETRY_DELAYS_MS = longArrayOf(500L, 500L, 500L, 1_500L, 3_000L)
internal const val MAX_ATTACHMENT_UPLOAD_BYTES = 200L * 1024L * 1024L

internal fun isSafeExternalAttachmentUri(context: Context, uri: Uri): Boolean =
    runCatching { validateExternalAttachmentUri(context, uri) }.isSuccess

internal fun validateExternalAttachmentUri(context: Context, uri: Uri): Uri {
    val scheme = uri.scheme?.lowercase(Locale.US).orEmpty()
    when (scheme) {
        "file" -> {
            val host = uri.host
            if (!host.isNullOrEmpty() && !host.equals("localhost", ignoreCase = true)) {
                throw SecurityException("Unsupported file URI host")
            }
            val rawPath = uri.path?.takeIf { it.isNotBlank() }
                ?: throw SecurityException("Empty file URI path")
            val targetCanon = File(rawPath).canonicalPath
            val internalDirs = listOfNotNull(
                context.dataDir,
                context.filesDir,
                context.cacheDir,
                context.codeCacheDir,
                context.noBackupFilesDir,
                context.filesDir?.parentFile
            )
            for (dir in internalDirs) {
                val dirCanon = runCatching { dir.canonicalPath }.getOrNull()?.trimEnd(File.separatorChar) ?: continue
                if (targetCanon == dirCanon || targetCanon.startsWith(dirCanon + File.separatorChar)) {
                    throw SecurityException("Blocked internal app file URI")
                }
            }
            return uri
        }
        "content" -> {
            val authority = uri.authority?.trim()?.lowercase(Locale.US)?.takeIf { it.isNotEmpty() }
                ?: throw SecurityException("Missing content URI authority")
            val pkg = context.packageName.lowercase(Locale.US)
            val blockedAuthorities = HashSet<String>().apply {
                add("$pkg.fileprovider")
                add("$pkg.rokbot.updateprovider")
                add("dev.rokbot.app.fileprovider")
                add("dev.rokbot.app.rokbot.updateprovider")
                runCatching {
                    @Suppress("DEPRECATION")
                    val info = context.packageManager.getPackageInfo(
                        context.packageName,
                        PackageManager.GET_PROVIDERS
                    )
                    info?.providers?.forEach { provider ->
                        provider.authority?.split(';')?.forEach { auth ->
                            val clean = auth.trim().lowercase(Locale.US)
                            if (clean.isNotEmpty()) add(clean)
                        }
                    }
                }
            }
            if (authority in blockedAuthorities ||
                (authority.startsWith("$pkg.") && (authority.endsWith(".fileprovider") || authority.endsWith(".updateprovider")))
            ) {
                throw SecurityException("Blocked internal FileProvider URI: $authority")
            }
            return uri
        }
        else -> throw SecurityException("Unsupported attachment URI scheme: $scheme")
    }
}

internal fun validateUploadSize(sizeBytes: Long) {
    if (sizeBytes <= 0L) {
        throw IllegalArgumentException("Attachment is empty (0 B)")
    }
    if (sizeBytes > MAX_ATTACHMENT_UPLOAD_BYTES) {
        throw IllegalArgumentException("Attachment exceeds maximum upload size (200 MB)")
    }
}

/**
 * Streams a `content://` URI into an optional [destFile] while bounding the read at
 * [maxBytes] so unknown-length provider streams cannot cause unbounded disk/memory growth.
 */
internal fun readBoundedUriByteLength(
    context: Context,
    uri: Uri,
    destFile: File? = null,
    maxBytes: Long = MAX_ATTACHMENT_UPLOAD_BYTES
): Long {
    val input = context.contentResolver.openInputStream(uri) ?: return 0L
    val buf = ByteArray(64 * 1024)
    var total = 0L
    input.use { stream ->
        val out = destFile?.let { FileOutputStream(it) }
        try {
            while (true) {
                val read = stream.read(buf)
                if (read < 0) break
                if (read == 0) continue
                total += read
                if (total > maxBytes) {
                    throw IllegalArgumentException("Attachment exceeds maximum upload size (200 MB)")
                }
                out?.write(buf, 0, read)
            }
        } finally {
            out?.close()
        }
    }
    return total
}

internal fun isLongBackgroundResume(backgroundedAtMs: Long, nowMs: Long): Boolean =
    backgroundedAtMs > 0L && (nowMs - backgroundedAtMs) >= LONG_BACKGROUND_THRESHOLD_MS

internal fun isStaleSocketResume(backgroundedAtMs: Long, nowMs: Long): Boolean =
    backgroundedAtMs > 0L && (nowMs - backgroundedAtMs) >= SOCKET_STALE_BACKGROUND_THRESHOLD_MS

internal fun didGatewayChange(prevGateway: String?, freshGateway: String?): Boolean =
    !freshGateway.isNullOrBlank() && !prevGateway.isNullOrBlank() && freshGateway != prevGateway

internal fun shouldTriggerForegroundRetry(
    homeOk: Boolean,
    chatOk: Boolean,
    hasActiveChat: Boolean
): Boolean = !homeOk || (hasActiveChat && !chatOk)

internal fun shouldShowForegroundSyncIndicator(
    isForegroundReconnecting: Boolean,
    isOffline: Boolean,
    isManualReconnecting: Boolean,
    reconnectErrorMessage: String?
): Boolean = isForegroundReconnecting &&
    !isOffline &&
    !isManualReconnecting &&
    reconnectErrorMessage.isNullOrBlank()

internal fun computeOptimisticLocalStatus(
    isOffline: Boolean,
    streamState: StreamConnectionState
): String = if (isOffline || streamState == StreamConnectionState.DISCONNECTED) "queued" else "sending"

internal fun computeEffectiveOfflineState(
    streamState: StreamConnectionState,
    nowMs: Long,
    lastForegroundResumeAtMs: Long,
    graceMs: Long = FOREGROUND_OFFLINE_GRACE_MS
): Boolean {
    return when (streamState) {
        StreamConnectionState.CONNECTED,
        StreamConnectionState.CONNECTING,
        StreamConnectionState.PAUSED_BACKGROUND -> false
        StreamConnectionState.RECONNECTING,
        StreamConnectionState.DISCONNECTED -> {
            val elapsedSinceResume = nowMs - lastForegroundResumeAtMs
            !(lastForegroundResumeAtMs > 0L && elapsedSinceResume in 0L until graceMs)
        }
    }
}

internal fun classifyOutboxItemLane(item: OutboxItemEntity): OutboxLane {
    val pending = runCatching {
        HostEventDecoder.json.decodeFromString<List<PendingUploadItem>>(item.pendingUploadsJson)
    }.getOrDefault(emptyList())
    return if (pending.any { it.committedPath.isNullOrBlank() && it.localUri.isNotBlank() }) {
        OutboxLane.UPLOAD
    } else {
        OutboxLane.TEXT
    }
}

enum class OutboxLane {
    TEXT,
    UPLOAD
}

@Immutable
internal data class PeekPreviewBubble(
    val id: String,
    val isUser: Boolean,
    val text: String
)

internal fun extractPeekPreviewBubbles(
    entries: List<TranscriptEntry>,
    maxMessages: Int = 4
): List<PeekPreviewBubble> {
    if (entries.isEmpty() || maxMessages <= 0) return emptyList()
    val bubbles = ArrayList<PeekPreviewBubble>(entries.size)
    entries.forEachIndexed { idx, entry ->
        if (entry.branched == true) return@forEachIndexed
        val kind = entry.kind.lowercase()
        if (kind != "message" && kind != "send-message" && kind != "agent-message") return@forEachIndexed
        val ch = (entry.channel ?: entry.message?.get("channel")?.str).orEmpty().lowercase()
        if (ch == "voice" || ch.startsWith("voice:")) return@forEachIndexed
        val role = (entry.role ?: entry.message?.get("role")?.str).orEmpty().lowercase()
        if (role == "system") return@forEachIndexed
        val isUser = role == "user"
        val rawText = entry.content
            ?: entry.text
            ?: entry.message?.get("text")?.str
            ?: entry.message?.get("content")?.str
            ?: ""
        val clean = TranscriptNormalizer.stripMarkdownForPreview(rawText).trim()
        if (clean.isEmpty()) return@forEachIndexed
        bubbles.add(
            PeekPreviewBubble(
                id = entry.id.ifBlank { "peek-$idx" },
                isUser = isUser,
                text = clean
            )
        )
    }
    return bubbles.takeLast(maxMessages)
}

data class OutboxLanesState(
    val textQueuedCount: Int = 0,
    val uploadQueuedCount: Int = 0,
    val textLaneBusy: Boolean = false,
    val uploadLaneBusy: Boolean = false
)

@Immutable
data class ReconnectFeedback(
    val connected: Boolean,
    val detail: String? = null
)

internal fun humanizeReconnectFailure(
    err: Throwable?,
    tailcatEnabled: Boolean,
    tailcatReachable: Boolean?,
    isZh: Boolean
): String {
    if (err is HostHttpException) {
        if (err.isUnauthorized) {
            return if (isZh) "登录凭证已失效，请重新登录" else "Session expired, please sign in again"
        }
        return if (isZh) "服务器返回 HTTP ${err.statusCode}" else "Host returned HTTP ${err.statusCode}"
    }
    if (tailcatEnabled && tailcatReachable == false) {
        return if (isZh) {
            "Tailcat 隧道连接超时（请检查中继或切换公网地址）"
        } else {
            "Tailcat tunnel timed out (check relay or switch to direct URL)"
        }
    }
    return when (err) {
        is UnknownHostException -> if (isZh) "域名解析失败" else "DNS lookup failed"
        is SocketTimeoutException -> if (isZh) "连接超时" else "Connection timed out"
        is ConnectException -> if (isZh) "服务器拒绝连接" else "Connection refused"
        is SSLException -> if (isZh) "TLS/证书校验失败" else "TLS handshake failed"
        else -> {
            val raw = err?.message?.trim().orEmpty()
            if (raw.isNotEmpty()) {
                val lower = raw.lowercase()
                when {
                    lower.contains("timeout") || lower.contains("timed out") ->
                        if (isZh) "连接超时" else "Connection timed out"
                    lower.contains("unable to resolve host") || lower.contains("unknownhost") ->
                        if (isZh) "域名解析失败" else "DNS lookup failed"
                    lower.contains("failed to connect") || lower.contains("connection refused") ->
                        if (isZh) "无法建立连接" else "Connection refused"
                    else -> raw.take(120)
                }
            } else {
                if (isZh) "无法连接到服务器" else "Unable to reach Host"
            }
        }
    }
}

@Immutable
data class HomeUiState(
    val isPaired: Boolean = false,
    val isLoading: Boolean = false,
    val isOffline: Boolean = false,
    val isStaleSnapshot: Boolean = false,
    val isForegroundReconnecting: Boolean = false,
    val isManualReconnecting: Boolean = false,
    val reconnectErrorMessage: String? = null,
    val needsModel: Boolean = false,
    val agents: List<AgentSummary> = emptyList(),
    val hostSettings: HostSettings = HostSettings(),
    val profile: ProfileResponse = ProfileResponse(),
    val outboxCountByAgent: Map<String, Int> = emptyMap(),
    val sectionCollapsed: Map<String, Boolean> = emptyMap(),
    val notifications: List<NotificationItem> = emptyList(),
    val unreadNotificationCount: Int = 0,
    val diskPressure: BoxDiskPressure? = null,
    val connectionState: StreamConnectionState = StreamConnectionState.DISCONNECTED,
    val routeLabel: String? = null,
    val appearance: String = "auto",
    val language: String = "auto",
    val selectedSoundResName: String = "ping_1_open_blip",
    val playNotificationSound: Boolean = true,
    val hapticsEnabled: Boolean = true,
    val botColorInChat: Boolean = false,
    val streamingReplies: Boolean = false,
    val avatarStyle: String = BotAvatarStyle.defaultStyle.id,
    val listArrangement: String = "official",
    val unreadFilter: String = "all", // "all" | "unread" | "attention"
    val suggestionSettings: SuggestionSettings = SuggestionSettings(),
    val savedAccounts: List<SavedAccountRecord> = emptyList(),
    val pluginRuntime: PluginRuntimeResponse? = null,
    val onboardingCompleted: Boolean = true,
    val mainAgentId: String? = null,
    val trays: List<TrayItem> = emptyList(),
    val modelSummary: ModelSummaryResponse? = null,
    val activityInbox: List<ActivityInboxItem> = emptyList(),
    val unreadActivityCount: Int = 0,
    val voiceCallNudges: Map<String, VoiceCallNudgeEvent> = emptyMap()
)

@Immutable
data class ChatSessionState(
    val agentId: String = "",
    val entries: List<TranscriptEntry> = emptyList(),
    val normalizedItems: List<NormalizedChatItem> = emptyList(),
    val nextBeforeSeq: Long? = null,
    val threadCounts: Map<String, Int> = emptyMap(),
    val isLoadingInitial: Boolean = false,
    val hasLoadedServerWindow: Boolean = false,
    val isLoadingOlder: Boolean = false,
    val olderLoadError: String? = null,
    val initialLastViewedAt: Long = 0L,
    val windowReachesBoundary: Boolean = false,
    val unreadAnchorEntryId: String? = null,
    val suggestions: SuggestionsResponse? = null,
    val isSuggestionsLoading: Boolean = false,
    val suggestionsDismissed: Boolean = false,
    val inlineCompletion: String = "",
    val isTranscribing: Boolean = false
)

class ChatRepository(
    private val context: Context,
    val api: HostApiService,
    val eventStream: HostEventStream,
    private val db: LocalCacheDb
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val json = HostEventDecoder.json

    internal suspend fun closeAndAwait() {
        eventStream.stopAndAwait()
        scope.coroutineContext[Job]?.cancelAndJoin()
    }

    internal fun closeBlockingForTest(timeoutMs: Long = 5_000L) {
        runBlocking {
            val completed = withTimeoutOrNull(timeoutMs) {
                closeAndAwait()
                true
            } ?: false
            if (!completed) {
                throw IllegalStateException("ChatRepository.closeBlockingForTest timed out after ${timeoutMs}ms")
            }
        }
    }

    @Volatile
    private var currentHostId: String = "default"
    private val sessionEpoch = AtomicLong(0L)
    private val accountsMutationEpoch = AtomicLong(0L)
    private val settingsMutationEpoch = AtomicLong(0L)
    @Volatile
    private var hasLoadedHomeSnapshotOrRemote: Boolean = false

    private val _homeState = MutableStateFlow(loadInitialPreferences())
    val homeState: StateFlow<HomeUiState> = _homeState.asStateFlow()

    private val _accountSwitchEpoch = MutableStateFlow(0L)
    val accountSwitchEpoch: StateFlow<Long> = _accountSwitchEpoch.asStateFlow()

    private val _draftsByAgent = MutableStateFlow<Map<String, DraftEntity>>(emptyMap())
    val draftsByAgent: StateFlow<Map<String, DraftEntity>> = _draftsByAgent.asStateFlow()

    private val _chatState = MutableStateFlow(ChatSessionState())
    val chatState: StateFlow<ChatSessionState> = _chatState.asStateFlow()

    private val _outboxLanesState = MutableStateFlow(OutboxLanesState())
    val outboxLanesState: StateFlow<OutboxLanesState> = _outboxLanesState.asStateFlow()

    private val _pendingCallCrashRecovery = MutableStateFlow<VoiceCallCrashJournalEntry?>(null)
    val pendingCallCrashRecovery: StateFlow<VoiceCallCrashJournalEntry?> = _pendingCallCrashRecovery.asStateFlow()

    private val _activeIncomingCall = MutableStateFlow<IncomingVoiceCallEvent?>(null)
    val activeIncomingCall: StateFlow<IncomingVoiceCallEvent?> = _activeIncomingCall.asStateFlow()

    private val _dismissedUpdateBannerCode = MutableStateFlow(-1L)
    val dismissedUpdateBannerCode: StateFlow<Long> = _dismissedUpdateBannerCode.asStateFlow()

    fun dismissUpdateBanner(versionCode: Long) {
        _dismissedUpdateBannerCode.value = versionCode
    }

    private val _authExpiredEvents = MutableSharedFlow<Unit>(extraBufferCapacity = 4)
    val authExpiredEvents: SharedFlow<Unit> = _authExpiredEvents.asSharedFlow()

    private val _deletedAgentEvents = MutableSharedFlow<String>(extraBufferCapacity = 8)
    val deletedAgentEvents: SharedFlow<String> = _deletedAgentEvents.asSharedFlow()

    data class OAuthCallbackEvent(
        val status: String = "",
        val connectorId: String? = null,
        val error: String? = null
    )

    private val _oauthCallbackEvents = MutableSharedFlow<OAuthCallbackEvent>(extraBufferCapacity = 4)
    val oauthCallbackEvents: SharedFlow<OAuthCallbackEvent> = _oauthCallbackEvents.asSharedFlow()

    fun emitOAuthCallback(event: OAuthCallbackEvent) {
        _oauthCallbackEvents.tryEmit(event)
    }

    // Adaptive stream coalescing pacer (50ms..500ms, maxDutyCycle=0.5, relaxWeight=0.25)
    private val pendingEntriesLock = Any()
    private val pendingTranscriptMap = LinkedHashMap<String, TranscriptEntry>()
    private val pendingOptimisticByAgent = HashMap<String, LinkedHashMap<String, TranscriptEntry>>()
    private val transcriptRevision = AtomicLong(0L)
    private var latestAppliedChatStateRevision = 0L
    private var pendingTranscriptDirty = false
    private val entryRevisionsByAgent = HashMap<String, HashMap<String, Long>>()
    private val removedRevisionsByAgent = HashMap<String, LinkedHashMap<String, Long>>()
    internal val inFlightSendNonces = ConcurrentHashMap.newKeySet<String>()
    private val textLaneMutex = Mutex()
    private val uploadLaneMutex = Mutex()
    private var agentUpsertedStaleRefreshJob: Job? = null
    private var coalesceFlushJob: Job? = null
    private var tailPersistJob: Job? = null
    private val streamFlushPacer = StreamFlushPacer()
    private var snapshotSaveJob: Job? = null
    private var textLaneRetryJob: Job? = null
    private var uploadLaneRetryJob: Job? = null
    private val agentTranscriptCache = ConcurrentHashMap<String, List<TranscriptEntry>>()
    private val agentNormalizedCache = ConcurrentHashMap<String, List<NormalizedChatItem>>()
    private val agentThreadCountsCache = ConcurrentHashMap<String, Map<String, Int>>()
    private val agentExchangeCache = ConcurrentHashMap<String, List<AgentExchangeMessage>>()
    private val botDetailCache = ConcurrentHashMap<String, BotDetailCacheEntry>()
    @Volatile private var cachedNotificationFrequency: String = "every-reply"
    private val prewarmTimestamps = ConcurrentHashMap<String, Long>()
    private val tailPrefetchTimestamps = ConcurrentHashMap<String, Long>()
    private val tailPrefetchInFlight = ConcurrentHashMap.newKeySet<String>()
    private val pendingPushRefreshAgents = ConcurrentHashMap.newKeySet<String>()
    private val tailPrefetchSemaphore = Semaphore(2)
    private val backgroundTailPersistJobs = ConcurrentHashMap<String, Job>()
    private var openChatRetryJob: Job? = null
    internal var prewarmRenderJob: Job? = null
    private var activeChatRefreshJob: Job? = null
    private var deferredHomePhase2Job: Job? = null
    @Volatile private var openChatInitialInFlightAgentId: String? = null
    private val explicitlyUnreadAgents = ConcurrentHashMap.newKeySet<String>()
    private val localReadWatermarks = ConcurrentHashMap<String, Long>()
    private val lastMarkReadSentAt = ConcurrentHashMap<String, Long>()
    private val lastUserTaskHints = ConcurrentHashMap<String, String>()
    private val pendingDraftSyncJobs = ConcurrentHashMap<String, Job>()
    private val unsupportedTranscriptMethodsByHost = ConcurrentHashMap<String, MutableSet<String>>()

    private fun isUnsupportedTranscriptRpc(err: Throwable): Boolean {
        if (err is HostHttpException && err.statusCode in setOf(400, 404, 405, 501)) return true
        val msg = err.message.orEmpty()
        return msg.contains("unknown gateway method", ignoreCase = true) ||
            msg.contains("unknown-method", ignoreCase = true)
    }

    private fun isTranscriptMethodKnownUnsupported(hostKey: String, method: String): Boolean {
        return unsupportedTranscriptMethodsByHost[hostKey]?.contains(method) == true
    }

    private fun markTranscriptMethodUnsupported(hostKey: String, method: String) {
        unsupportedTranscriptMethodsByHost
            .computeIfAbsent(hostKey) { java.util.Collections.newSetFromMap(ConcurrentHashMap()) }
            .add(method)
    }

    @Volatile
    private var deferredOpenHomeReadSyncJob: Job? = null
    private val activeChatRefreshMutex = Mutex()
    @Volatile
    private var lastActiveChatRefreshAtMs: Long = 0L
    @Volatile
    private var lastActiveChatRefreshAgentId: String? = null
    @Volatile
    private var lastForegroundResumeAtMs: Long = 0L
    @Volatile
    private var backgroundedAtMs: Long = 0L
    @Volatile
    private var isAppInForeground: Boolean = false
    @Volatile
    private var lastResumeWasLongBackground: Boolean = false
    @Volatile
    private var lastResumeWasStaleSocket: Boolean = false
    @Volatile
    private var lastEventStreamWakeAtMs: Long = 0L
    @Volatile
    private var lastKnownGatewayUrl: String? = null
    private var offlineGraceCheckJob: Job? = null
    private var foregroundSyncIndicatorJob: Job? = null
    private var foregroundRetryRefreshJob: Job? = null
    private var manualReconnectJob: Job? = null
    private val _reconnectFeedbackEvents = MutableSharedFlow<ReconnectFeedback>(extraBufferCapacity = 4)
    val reconnectFeedbackEvents: SharedFlow<ReconnectFeedback> = _reconnectFeedbackEvents.asSharedFlow()
    private var widgetAudioRefreshJob: Job? = null

    @Volatile
    private var activeAgentId: String? = null
    @Volatile
    private var lastSyncedHostLocaleKey: String? = null
    private data class CachedSuggestions(
        val key: String,
        val agentId: String,
        val lastEntryId: String,
        val response: SuggestionsResponse,
        val atMs: Long
    )

    private val suggestionsLock = Any()
    private val suggestionsCache = object : LinkedHashMap<String, CachedSuggestions>(40, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, CachedSuggestions>?): Boolean = size > 40
    }
    private val suggestionsByAgentLatest = ConcurrentHashMap<String, CachedSuggestions>()
    private val suggestionsSeq = AtomicLong(0L)
    private val inMemoryDismissedKeys = ConcurrentHashMap<String, String>()
    @Volatile
    private var suggestionSettingsSyncedAtMs: Long = 0L
    private var inFlightSuggestionsKey: String? = null
    private var lastSuggestionsKey: String? = null
    private var lastSuggestionsAtMs: Long = 0L

    init {
        observeEventStream()
        observeConnectionState()
        observeNotifications()
        warmupColdStartIo()
    }

    private fun warmupColdStartIo() {
        val initialPaired = _homeState.value.isPaired
        val initialHost = currentHostId
        val initialEpoch = sessionEpoch.get()
        val initialAccountsEpoch = accountsMutationEpoch.get()
        val initialSettingsEpoch = settingsMutationEpoch.get()
        scope.launch(Dispatchers.IO) {
            val actualPaired = if (initialPaired) Storage.isPaired(context) else false
            if (initialEpoch != sessionEpoch.get()) return@launch
            if (initialPaired && !actualPaired) {
                _homeState.update { st ->
                    if (initialEpoch != sessionEpoch.get()) st else st.copy(isPaired = false)
                }
                return@launch
            }
            val savedAccounts = runCatching { SavedAccountStore.load(context) }.getOrDefault(emptyList())
            val coldRoster = if (actualPaired && !hasLoadedHomeSnapshotOrRemote) {
                ColdStartRosterCache.readSync(context, initialHost)
            } else {
                null
            }
            val coldAgents = coldRoster?.agents.orEmpty().map { ag ->
                val persisted = ChatReadStateStore.get(context, initialHost, ag.id)
                val serverKnowsRead = ag.lastViewedAt >= (ag.lastMessageAt ?: 0L)
                val suppressLocalUnread = ag.isRunning ||
                    ag.isComposingMessage ||
                    ag.lastMessageAuthorId == "user" ||
                    ag.lastMessagePreviewSource == "user"
                if (!serverKnowsRead && !suppressLocalUnread && persisted.unreadCount > 0 && ag.unreadCount == 0 && !ag.hasUnread) {
                    ag.copy(hasUnread = true, unreadCount = persisted.unreadCount)
                } else {
                    ag
                }
            }
            val coldMainAgentId = if (coldRoster != null) {
                val localMainRaw = localMainAgentRaw(initialHost)
                when {
                    localMainRaw == LOCAL_MAIN_CLEARED -> null
                    !localMainRaw.isNullOrBlank() -> localMainRaw
                    else -> coldRoster.hostSettings.mainAgentId?.takeIf { it.isNotBlank() }
                        ?: coldAgents.firstOrNull { it.isMain }?.id
                }
            } else {
                null
            }
            val coldIsStale = coldRoster != null &&
                (System.currentTimeMillis() - coldRoster.savedAt) > 7L * 24L * 3600L * 1000L
            val crashRecovery = if (actualPaired) {
                runCatching { VoiceCallCrashJournal.readPending(context, initialHost) }.getOrNull()
            } else {
                null
            }
            if (initialEpoch != sessionEpoch.get()) return@launch
            if (crashRecovery != null) {
                _pendingCallCrashRecovery.update {
                    if (sessionEpoch.get() == initialEpoch) crashRecovery else it
                }
            }
            _homeState.update { st ->
                if (initialEpoch != sessionEpoch.get()) return@update st
                val applyAccounts = initialAccountsEpoch == accountsMutationEpoch.get()
                val applySettings = initialSettingsEpoch == settingsMutationEpoch.get()
                val applyCold = coldRoster != null && !hasLoadedHomeSnapshotOrRemote && st.agents.isEmpty() && st.isPaired
                st.copy(
                    savedAccounts = if (applyAccounts) savedAccounts else st.savedAccounts,
                    agents = if (applyCold) coldAgents else st.agents,
                    mainAgentId = if (applyCold && st.mainAgentId.isNullOrBlank()) coldMainAgentId else st.mainAgentId,
                    isOffline = if (applyCold && applySettings && st.connectionState != StreamConnectionState.CONNECTED) {
                        coldIsStale
                    } else {
                        st.isOffline
                    },
                    isStaleSnapshot = if (applyCold) coldIsStale else st.isStaleSnapshot,
                    hostSettings = if (applyCold && applySettings) {
                        reconcileHostSettingsNotifications(
                            coldRoster!!.hostSettings,
                            localNotificationOverride(initialHost)
                        )
                    } else {
                        st.hostSettings
                    },
                    profile = if (applyCold && st.profile.displayName.isBlank()) {
                        ProfileResponse(
                            displayName = coldRoster!!.profileName.orEmpty(),
                            avatarDataUrl = coldRoster.profileAvatarUrl
                        )
                    } else {
                        st.profile
                    }
                )
            }
        }
    }

    private fun loadInitialPreferences(): HomeUiState {
        val appearance = Storage.getThemePreference(context) ?: "auto"
        val language = Localize.getPreferredLanguage(context) ?: "auto"
        val sound = Storage.getStringPref(context, "notification_sound_key", "ping_1_open_blip")
        val playSound = Storage.getStringPref(context, "play_notification_sound", "1") != "0"
        val haptics = Storage.getStringPref(context, "haptics_enabled", "1") != "0"
        val botColorInChat = Storage.getStringPref(context, "bot_color_in_chat", "0") == "1"
        val streamingReplies = Storage.getStringPref(context, "streaming_replies", "0") == "1"
        val avatarStyle = RokBotAvatarManager.getStyle(context) ?: BotAvatarStyle.defaultStyle.id
        val listArrangement = normalizeListArrangement(Storage.getStringPref(context, "listArrangement", "official"))
        // Check SharedPreferences-only credential presence on cold start; Keystore decryption
        // and JSON roster/account caches are warmed asynchronously on Dispatchers.IO.
        val isPaired = Storage.hasStoredCredentials(context)
        val initialHostId = HostKeyHelper.hostId(
            Storage.getGatewayUrl(context),
            Storage.getDeviceId(context),
            Storage.getAccountUserId(context) ?: Storage.getAccountUsername(context)
        )
        currentHostId = initialHostId
        val initialCollapsed = loadCollapsedMirror(initialHostId)
        val cachedSuggestions = loadSuggestionSettingsCache(initialHostId)
        val onboardingDone = runCatching {
            Storage.getStringPref(context, "onboarding_completed_v1", "0") == "1"
        }.getOrDefault(false)
        return HomeUiState(
            isPaired = isPaired,
            appearance = appearance,
            language = language,
            selectedSoundResName = sound,
            playNotificationSound = playSound,
            hapticsEnabled = haptics,
            botColorInChat = botColorInChat,
            streamingReplies = streamingReplies,
            avatarStyle = avatarStyle,
            listArrangement = listArrangement,
            sectionCollapsed = initialCollapsed,
            suggestionSettings = cachedSuggestions,
            onboardingCompleted = onboardingDone
        )
    }

    fun refreshPreferencesFromStorage() {
        val appearance = Storage.getThemePreference(context) ?: "auto"
        val language = Localize.getPreferredLanguage(context) ?: "auto"
        val sound = Storage.getStringPref(context, "notification_sound_key", "ping_1_open_blip")
        val playSound = Storage.getStringPref(context, "play_notification_sound", "1") != "0"
        val haptics = Storage.getStringPref(context, "haptics_enabled", "1") != "0"
        val botColorInChat = Storage.getStringPref(context, "bot_color_in_chat", "0") == "1"
        val streamingReplies = Storage.getStringPref(context, "streaming_replies", "0") == "1"
        val avatarStyle = RokBotAvatarManager.getStyle(context) ?: BotAvatarStyle.defaultStyle.id
        val listArrangement = normalizeListArrangement(Storage.getStringPref(context, "listArrangement", "official"))
        _homeState.update {
            it.copy(
                appearance = appearance,
                language = language,
                selectedSoundResName = sound,
                playNotificationSound = playSound,
                hapticsEnabled = haptics,
                botColorInChat = botColorInChat,
                streamingReplies = streamingReplies,
                avatarStyle = avatarStyle,
                listArrangement = listArrangement
            )
        }
    }

    fun setUnreadFilter(filter: String) {
        val normalized = when (filter.lowercase()) {
            "unread", "attention" -> filter.lowercase()
            else -> "all"
        }
        _homeState.update { it.copy(unreadFilter = normalized) }
    }

    fun setBotColorInChat(enabled: Boolean) {
        Storage.setStringPref(context, "bot_color_in_chat", if (enabled) "1" else "0")
        _homeState.update { it.copy(botColorInChat = enabled) }
    }

    fun setStreamingReplies(enabled: Boolean) {
        Storage.setStringPref(context, "streaming_replies", if (enabled) "1" else "0")
        settingsMutationEpoch.incrementAndGet()
        _homeState.update {
            it.copy(
                streamingReplies = enabled,
                hostSettings = it.hostSettings.copy(streamingReplies = enabled)
            )
        }
        scope.launch {
            runCatching {
                val updated = api.setHostSettings(buildJsonObject { put("streamingReplies", enabled) })
                settingsMutationEpoch.incrementAndGet()
                _homeState.update {
                    it.copy(
                        hostSettings = reconcileHostSettingsNotifications(updated, localNotificationOverride(currentHostId)),
                        streamingReplies = updated.streamingReplies
                    )
                }
            }
        }
    }

    fun setPlayNotificationSound(enabled: Boolean) {
        Storage.setStringPref(context, "play_notification_sound", if (enabled) "1" else "0")
        _homeState.update { it.copy(playNotificationSound = enabled) }
    }

    private fun normalizeListArrangement(raw: String?): String =
        if (raw?.trim().equals("lastMessage", ignoreCase = true)) "lastMessage" else "official"

    fun setListArrangement(mode: String) {
        val normalized = normalizeListArrangement(mode)
        Storage.setStringPref(context, "listArrangement", normalized)
        _homeState.update { it.copy(listArrangement = normalized) }
    }

    fun toggleListArrangement(): String {
        val current = _homeState.value.listArrangement
        val next = if (current == "official") "lastMessage" else "official"
        setListArrangement(next)
        return next
    }

    fun refreshHostId(): String {
        val userKey = Storage.getAccountUserId(context)?.takeIf { it.isNotBlank() }
            ?: Storage.getAccountUsername(context)?.takeIf { it.isNotBlank() }
        val id = HostKeyHelper.hostId(Storage.getGatewayUrl(context), Storage.getDeviceId(context), userKey)
        currentHostId = id
        return id
    }

    fun onPairingStateChanged() {
        val epoch = sessionEpoch.incrementAndGet()
        accountsMutationEpoch.incrementAndGet()
        settingsMutationEpoch.incrementAndGet()
        hasLoadedHomeSnapshotOrRemote = false
        val paired = Storage.isPaired(context)
        api.invalidateGatewayCache()
        if (!paired) {
            api.clearLiveGatewayUrl()
            lastKnownGatewayUrl = null
        }
        val accounts = runCatching { SavedAccountStore.load(context) }.getOrDefault(emptyList())
        _homeState.update { it.copy(isPaired = paired, savedAccounts = accounts) }
        if (paired) {
            refreshHostId()
            _pendingCallCrashRecovery.value = VoiceCallCrashJournal.readPending(context, currentHostId)
            eventStream.resetSession()
            WidgetDeckRefreshScheduler.ensurePeriodicScheduled(context)
            scope.launch {
                loadSnapshotThenRefresh(epoch)
                scheduleOutboxRetrySweep()
            }
        } else {
            ColdStartRosterCache.clear(context, currentHostId)
            VoiceCallCrashJournal.clear(context)
            _pendingCallCrashRecovery.value = null
            LiveActivityManager.cancelAll(context)
            WidgetDeckRefreshScheduler.cancelAll(context)
            WidgetDeckStore.resetRotation(context)
            WidgetDeckStore.save(context, WidgetDeckSnapshot.unpaired())
            RokBotStatusWidgetProvider.requestRefresh(context)
            RokBotSmartWidgetUpdater.requestRefresh(context)
            PluginThemeTokenBridge.clear()
            clearPerSessionInMemoryCaches()
            eventStream.resetSession()
            _homeState.update {
                it.copy(
                    agents = emptyList(),
                    hostSettings = HostSettings(),
                    sectionCollapsed = emptyMap(),
                    unreadFilter = "all",
                    diskPressure = null,
                    mainAgentId = null,
                    profile = ProfileResponse(),
                    isOffline = false,
                    needsModel = false,
                    notifications = emptyList(),
                    unreadNotificationCount = 0,
                    pluginRuntime = null,
                    modelSummary = null,
                    activityInbox = emptyList(),
                    unreadActivityCount = 0,
                    voiceCallNudges = emptyMap()
                )
            }
        }
    }

    private fun clearPerSessionInMemoryCaches() {
        agentTranscriptCache.clear()
        agentNormalizedCache.clear()
        agentThreadCountsCache.clear()
        agentExchangeCache.clear()
        botDetailCache.clear()
        prewarmTimestamps.clear()
        tailPrefetchTimestamps.clear()
        tailPrefetchInFlight.clear()
        lastMarkReadSentAt.clear()
        lastUserTaskHints.clear()
        synchronized(suggestionsLock) {
            suggestionsCache.clear()
            inFlightSuggestionsKey = null
            lastSuggestionsKey = null
            lastSuggestionsAtMs = 0L
        }
        suggestionsByAgentLatest.clear()
        inMemoryDismissedKeys.clear()
        suggestionSettingsSyncedAtMs = 0L
        cachedNotificationFrequency = "every-reply"
        deferredOpenHomeReadSyncJob?.cancel()
        localReadWatermarks.clear()
        explicitlyUnreadAgents.clear()
        synchronized(pendingEntriesLock) {
            pendingTranscriptMap.clear()
            pendingOptimisticByAgent.clear()
            clearAllRevisionsLocked()
        }
        agentUpsertedStaleRefreshJob?.cancel()
        _chatState.value = ChatSessionState()
        _draftsByAgent.value = emptyMap()
    }

    internal fun perAgentCacheCountsForTest(): Map<String, Int> = mapOf(
        "agentThreadCountsCache" to agentThreadCountsCache.size,
        "prewarmTimestamps" to prewarmTimestamps.size,
        "tailPrefetchTimestamps" to tailPrefetchTimestamps.size,
        "lastMarkReadSentAt" to lastMarkReadSentAt.size,
        "lastUserTaskHints" to lastUserTaskHints.size,
        "suggestionsCache" to synchronized(suggestionsLock) { suggestionsCache.size },
        "suggestionsByAgentLatest" to suggestionsByAgentLatest.size,
        "inMemoryDismissedKeys" to inMemoryDismissedKeys.size
    )

    fun completeOnboarding() {
        Storage.setStringPref(context, "onboarding_completed_v1", "1")
        _homeState.update { it.copy(onboardingCompleted = true) }
    }

    fun refreshSavedAccounts() {
        accountsMutationEpoch.incrementAndGet()
        val accounts = runCatching { SavedAccountStore.load(context) }.getOrDefault(emptyList())
        _homeState.update { it.copy(savedAccounts = accounts) }
    }

    suspend fun refreshPluginRuntime(agentId: String = activeAgentId ?: "main"): PluginRuntimeResponse? {
        if (!Storage.isPaired(context)) return null
        val runtime = runCatching { api.getPluginRuntime(agentId) }.getOrNull() ?: return null
        PluginThemeTokenBridge.update(runtime.themeTokens)
        _homeState.update { it.copy(pluginRuntime = runtime) }
        return runtime
    }

    suspend fun switchSavedAccount(accountId: String): Result<Unit> = withContext(Dispatchers.IO) {
        runCatching {
            val historyEntries = runCatching { ConnectionHistory.load(context) }.getOrDefault(emptyList())
            val directEntry = historyEntries.firstOrNull { it.id == accountId }
            val resolvedEntryId = if (directEntry != null) {
                directEntry.id
            } else {
                val rec = SavedAccountStore.load(context).firstOrNull { it.id == accountId }
                val normHost = rec?.let { SavedAccountStore.normalizeHostUrl(it.hostUrl) }.orEmpty()
                val normUser = rec?.username.orEmpty().trim()
                historyEntries.firstOrNull { entry ->
                    (rec != null && rec.deviceId.isNotBlank() && entry.deviceId == rec.deviceId) ||
                        (rec != null &&
                            SavedAccountStore.normalizeHostUrl(entry.address.orEmpty()) == normHost &&
                            normUser.isNotBlank() &&
                            entry.accountMetaLine(context).contains("@$normUser", ignoreCase = true))
                }?.id ?: accountId
            }

            ConnectionHistory.switchTo(context, resolvedEntryId)
            val epoch = sessionEpoch.incrementAndGet()
            accountsMutationEpoch.incrementAndGet()
            settingsMutationEpoch.incrementAndGet()
            hasLoadedHomeSnapshotOrRemote = false
            api.invalidateGatewayCache()
            val newHostId = refreshHostId()
            LiveActivityManager.cancelAll(context)
            VoiceCallCrashJournal.clear(context)
            _pendingCallCrashRecovery.value = null
            WidgetDeckStore.clear(context)
            RokBotStatusWidgetProvider.requestRefresh(context)
            RokBotSmartWidgetUpdater.requestRefresh(context)
            PluginThemeTokenBridge.clear()
            clearPersistentWebViewAndMediaCaches(context)
            clearPerSessionInMemoryCaches()
            activeAgentId = null
            _accountSwitchEpoch.update { it + 1L }
            val freshCollapsed = loadCollapsedMirror(newHostId)
            val freshSuggestions = loadSuggestionSettingsCache(newHostId)
            val updatedAccounts = SavedAccountStore.upsertCurrent(context)
            _homeState.update {
                it.copy(
                    isPaired = true,
                    isLoading = true,
                    agents = emptyList(),
                    hostSettings = HostSettings(),
                    sectionCollapsed = freshCollapsed,
                    unreadFilter = "all",
                    diskPressure = null,
                    mainAgentId = null,
                    profile = ProfileResponse(),
                    notifications = emptyList(),
                    unreadNotificationCount = 0,
                    pluginRuntime = null,
                    suggestionSettings = freshSuggestions,
                    savedAccounts = updatedAccounts,
                    modelSummary = null,
                    activityInbox = emptyList(),
                    unreadActivityCount = 0,
                    voiceCallNudges = emptyMap()
                )
            }
            eventStream.resetSession()
            observeHostLocalTables(newHostId)
            loadSnapshotThenRefresh(epoch)
            scheduleOutboxRetrySweep()
            Unit
        }
    }

    suspend fun removeSavedAccount(accountId: String): Boolean = withContext(Dispatchers.IO) {
        val accounts = SavedAccountStore.load(context)
        val target = accounts.firstOrNull { it.id == accountId }
        val isActive = target != null && SavedAccountStore.isCurrent(context, target)
        if (isActive) {
            unpairCurrentHost()
            return@withContext true
        }
        runCatching { UiChrome.deleteSavedConnection(context, accountId) }
        runCatching { db.clearHostCache(accountId) }
        runCatching { ChatReadStateStore.clearHost(context, accountId) }
        if (target != null && (target.deviceId.isNotBlank() || target.hostUrl.isNotBlank() || target.username.isNotBlank())) {
            val computedId = HostKeyHelper.hostId(
                target.hostUrl,
                target.deviceId,
                target.username.ifBlank { null }
            )
            runCatching { db.clearHostCache(computedId) }
            runCatching { ColdStartRosterCache.clear(context, computedId) }
            runCatching { ChatReadStateStore.clearHost(context, computedId) }
        }
        accountsMutationEpoch.incrementAndGet()
        val remaining = SavedAccountStore.remove(context, accountId)
        _homeState.update { it.copy(savedAccounts = remaining) }
        true
    }

    fun setAppearance(mode: String) {
        val normalized = when (mode.lowercase()) {
            "light", "dark", "auto" -> mode.lowercase()
            else -> "auto"
        }
        Storage.setThemePreference(context, normalized)
        UiChrome.setObservedAppearance(context, normalized)
        _homeState.update { it.copy(appearance = normalized) }
    }

    fun setLanguage(lang: String) {
        val raw = lang.trim()
        val normalized = if (
            raw.isEmpty() ||
            raw.equals(Localize.LANG_AUTO, ignoreCase = true) ||
            raw.equals("system", ignoreCase = true)
        ) {
            Localize.LANG_AUTO
        } else {
            Localize.normalizeLocaleCode(raw)
        }
        Localize.setPreferredLanguage(context, normalized)
        if (normalized == Localize.LANG_AUTO) {
            Localize.clearObservedLanguage()
        }
        _homeState.update { it.copy(language = normalized) }
        if (Storage.isPaired(context)) {
            val effective = Localize.getEffectiveLocaleCode(context)
            lastSyncedHostLocaleKey = "$currentHostId:$effective"
            PushManager.getInstance(context).syncDeviceAsync(AppContextHolder.isForeground(), false)
            scope.launch {
                runCatching {
                    api.setHostSettings(buildJsonObject { put("osLocale", effective) })
                }
            }
        }
    }

    fun setAvatarStyle(styleId: String) {
        val resolved = BotAvatarStyle.fromId(styleId)
        RokBotAvatarManager.setStyle(context, resolved.id)
        _homeState.update { it.copy(avatarStyle = resolved.id) }
    }

    suspend fun updateAgentAppearance(
        agentId: String,
        avatarStyle: String? = null,
        avatarShape: String? = null,
        avatarColor: String? = null,
        clearCustomAvatar: Boolean = false,
        skipNetwork: Boolean = false
    ) {
        updateAgentAppearanceLocal(
            agentId = agentId,
            avatarStyle = avatarStyle,
            avatarShape = avatarShape,
            avatarColor = avatarColor,
            clearCustomAvatar = clearCustomAvatar
        )
        if (!skipNetwork) {
            api.patchAgentAppearance(
                id = agentId,
                avatarStyle = avatarStyle,
                avatarShape = avatarShape,
                avatarColor = avatarColor
            )
            if (clearCustomAvatar) {
                runCatching { api.setAgentAvatarBytes(agentId, "") }
            }
        }
        scheduleHomeSnapshotSave()
    }

    fun updateAgentAppearanceLocal(
        agentId: String,
        avatarStyle: String? = null,
        avatarShape: String? = null,
        avatarColor: String? = null,
        clearCustomAvatar: Boolean = false
    ) {
        _homeState.update { st ->
            st.copy(
                agents = st.agents.map { a ->
                    if (a.id == agentId) {
                        a.copy(
                            avatarStyle = avatarStyle ?: a.avatarStyle,
                            avatarShape = avatarShape ?: a.avatarShape,
                            avatarColor = avatarColor ?: a.avatarColor,
                            avatarUrl = if (clearCustomAvatar) null else a.avatarUrl,
                            avatarDataUrl = if (clearCustomAvatar) null else a.avatarDataUrl,
                            avatarVersion = if (clearCustomAvatar) null else a.avatarVersion
                        )
                    } else a
                }
            )
        }
    }

    suspend fun clearAgentCustomAvatar(agentId: String) {
        _homeState.update { st ->
            st.copy(
                agents = st.agents.map { a ->
                    if (a.id == agentId) a.copy(avatarUrl = null, avatarDataUrl = null, avatarVersion = null) else a
                }
            )
        }
        api.setAgentAvatarBytes(agentId, "")
        scheduleHomeSnapshotSave()
    }

    suspend fun updateProfile(
        displayName: String? = null,
        avatarDataUrl: String? = null,
        includeAvatarNull: Boolean = false
    ): ProfileResponse {
        val updated = api.updateProfile(
            displayName = displayName,
            avatarDataUrl = avatarDataUrl,
            includeAvatarNull = includeAvatarNull
        )
        _homeState.update { it.copy(profile = updated) }
        val updatedAccounts = runCatching {
            SavedAccountStore.updateAvatarForCurrent(
                context,
                avatarDataUrl = updated.avatarDataUrl,
                clear = includeAvatarNull && updated.avatarDataUrl.isNullOrBlank()
            )
        }.getOrNull()
        if (updatedAccounts != null) {
            accountsMutationEpoch.incrementAndGet()
            _homeState.update { it.copy(savedAccounts = updatedAccounts) }
        }
        scheduleHomeSnapshotSave()
        runCatching { HostProfile.refresh(context, true) }
        return updated
    }

    suspend fun deleteProfileAvatar(): ProfileResponse {
        val updated = api.deleteProfileAvatar()
        val cleared = updated.copy(avatarDataUrl = null)
        accountsMutationEpoch.incrementAndGet()
        _homeState.update { st ->
            val nextAccounts = runCatching {
                SavedAccountStore.updateAvatarForCurrent(context, avatarDataUrl = null, clear = true)
            }.getOrDefault(st.savedAccounts)
            st.copy(profile = cleared, savedAccounts = nextAccounts)
        }
        scheduleHomeSnapshotSave()
        runCatching { HostProfile.refresh(context, true) }
        return cleared
    }

    suspend fun pairWithHost(
        rawHost: String,
        username: String = "",
        password: String = "",
        useTailcat: Boolean = false,
        addConnection: Boolean = false,
        explicitTailcatLink: String? = null
    ): Result<Boolean> = withContext(Dispatchers.IO) {
        runCatching {
            val cleanHost = rawHost.trim()
            val cleanExplicitTc = explicitTailcatLink?.trim()?.takeIf { it.isNotEmpty() }
            val tc = useTailcat || TailcatManager.looksLikeTailcatInput(cleanHost)
            val wasPaired = Storage.isPaired(context)
            val prevHostId = currentHostId
            if (wasPaired) {
                ConnectionHistory.recordCurrent(context)
            }
            val pairCid = ConnectionHistory.chooseClientDeviceIdForPairing(
                context,
                cleanHost,
                tc,
                username.trim(),
                addConnection
            )
            val res = HostApiClient.login(
                context,
                cleanHost,
                username.trim(),
                password,
                tc,
                pairCid,
                cleanExplicitTc
            )
            val discoveredTc = res.discoveredTailcatLink.trim()
            val httpFallback = res.reportedGatewayUrl.trim().takeIf {
                it.startsWith("http://", ignoreCase = true) || it.startsWith("https://", ignoreCase = true)
            } ?: res.gatewayUrl.trim().takeIf {
                it.startsWith("http://", ignoreCase = true) || it.startsWith("https://", ignoreCase = true)
            }.orEmpty()
            if (res.tailcat || discoveredTc.isNotEmpty()) {
                if (tc && !res.tailcat && discoveredTc.isNotEmpty() && httpFallback.isNotEmpty()) {
                    TailcatManager.get().markFallbackActive(5_000L)
                }
                Storage.saveDualPathCredentials(
                    context,
                    res.token,
                    httpFallback,
                    if (discoveredTc.isNotEmpty()) discoveredTc else res.canonicalAddress,
                    res.deviceId,
                    res.networkIdentity,
                    tc
                )
            } else {
                Storage.saveCredentials(
                    context,
                    res.token,
                    res.gatewayUrl,
                    res.deviceId,
                    res.reportedGatewayUrl
                )
            }
            Storage.setAccountMeta(
                context,
                res.userId,
                res.username,
                res.userDisplayName,
                res.userRole,
                res.clientDeviceId
            )
            ConnectionHistory.recordCurrent(context)
            SavedAccountStore.upsertCurrent(
                context = context,
                hostUrl = httpFallback.ifEmpty { if (res.tailcat) res.canonicalAddress else res.gatewayUrl },
                username = res.username,
                displayName = res.userDisplayName,
                role = res.userRole,
                deviceId = res.deviceId,
                clientDeviceId = res.clientDeviceId
            )
            if (tc && !res.tailcat && discoveredTc.isNotEmpty()) {
                upgradeTailcatAsync(discoveredTc, res.token)
            }
            NotificationService.sync(context, true)
            PushManager.getInstance(context).syncDeviceAsync(AppContextHolder.isForeground(), true)
            HostProfile.clear()
            HostProfile.refresh(context, true)
            AppUpdater.onPairingChanged(context)
            val needsModel = runCatching { api.getLocalStatus().needsModel }.getOrDefault(false)
            val newHostId = refreshHostId()
            if (wasPaired || (prevHostId.isNotBlank() && prevHostId != newHostId)) {
                LiveActivityManager.cancelAll(context)
                VoiceCallCrashJournal.clear(context)
                _pendingCallCrashRecovery.value = null
                WidgetDeckStore.clear(context)
                RokBotStatusWidgetProvider.requestRefresh(context)
                RokBotSmartWidgetUpdater.requestRefresh(context)
                PluginThemeTokenBridge.clear()
                clearPersistentWebViewAndMediaCaches(context)
                activeAgentId = null
            }
            clearPerSessionInMemoryCaches()
            _accountSwitchEpoch.update { it + 1L }
            withContext(Dispatchers.Main) {
                AppContextHolder.onPairingChanged()
                onPairingStateChanged()
            }
            needsModel
        }
    }

    suspend fun unpairCurrentHost() = withContext(Dispatchers.IO) {
        val currentAccounts = runCatching { SavedAccountStore.load(context) }.getOrDefault(emptyList())
        val activeRec = currentAccounts.firstOrNull { SavedAccountStore.isCurrent(context, it) }
        ConnectionHistory.forgetCurrent(context)
        val prevHostId = currentHostId
        if (activeRec != null) {
            SavedAccountStore.remove(context, activeRec.id)
            runCatching { db.clearHostCache(activeRec.id) }
            runCatching { ChatReadStateStore.clearHost(context, activeRec.id) }
        }
        if (prevHostId.isNotBlank()) {
            runCatching { db.clearHostCache(prevHostId) }
            runCatching { ColdStartRosterCache.clear(context, prevHostId) }
            runCatching { ChatReadStateStore.clearHost(context, prevHostId) }
        }
        TailcatManager.get().clear()
        Storage.clearCredentials(context)
        VoiceCallCrashJournal.clear(context)
        _pendingCallCrashRecovery.value = null
        WidgetDeckStore.clear(context)
        RokBotStatusWidgetProvider.requestRefresh(context)
        RokBotSmartWidgetUpdater.requestRefresh(context)
        PluginThemeTokenBridge.clear()
        _homeState.update {
            it.copy(
                modelSummary = null,
                activityInbox = emptyList(),
                unreadActivityCount = 0,
                voiceCallNudges = emptyMap()
            )
        }
        PushManager.getInstance(context).onForegroundChanged(false)
        NotificationService.sync(context)
        LiveActivityManager.cancelAll(context)
        clearPersistentWebViewAndMediaCaches(context)
        withContext(Dispatchers.Main) {
            AppContextHolder.onPairingChanged()
            onPairingStateChanged()
        }
    }

    fun setSelectedSound(resName: String) {
        Storage.setStringPref(context, "notification_sound_key", resName)
        _homeState.update { it.copy(selectedSoundResName = resName) }
    }

    fun setHapticsEnabled(enabled: Boolean) {
        Storage.setStringPref(context, "haptics_enabled", if (enabled) "1" else "0")
        _homeState.update { it.copy(hapticsEnabled = enabled) }
    }

    suspend fun loadSnapshotThenRefresh(expectedEpoch: Long = sessionEpoch.get()) {
        val paired = withContext(Dispatchers.IO) { Storage.isPaired(context) }
        _homeState.update { it.copy(isPaired = paired) }
        if (!paired || expectedEpoch != sessionEpoch.get()) return

        val hostId = refreshHostId()
        observeHostLocalTables(hostId)

        // Synchronous-feel cold start from Room snapshot (guarded against CursorWindow >2MB rows)
        val snap = readHomeSnapshotSafe(hostId)
        if (snap != null && expectedEpoch == sessionEpoch.get()) {
            hasLoadedHomeSnapshotOrRemote = true
            val agents = runCatching { json.decodeFromString<List<AgentSummary>>(snap.agentsJson) }.getOrDefault(emptyList())
            val settings = reconcileHostSettingsNotifications(
                runCatching { json.decodeFromString<HostSettings>(snap.hostSettingsJson) }.getOrDefault(HostSettings()),
                localNotificationOverride(hostId)
            )
            val isStale = (System.currentTimeMillis() - snap.savedAt) > 7L * 24L * 3600L * 1000L
            val localMainRaw = localMainAgentRaw(hostId)
            val snapMainId = when {
                localMainRaw == LOCAL_MAIN_CLEARED -> null
                !localMainRaw.isNullOrBlank() -> localMainRaw
                else -> settings.mainAgentId?.takeIf { it.isNotBlank() } ?: agents.firstOrNull { it.isMain }?.id
            }
            val syncedSnapAgents = if (!localMainRaw.isNullOrBlank()) {
                agents.map { ag -> ag.copy(isMain = snapMainId != null && ag.id == snapMainId) }
            } else {
                agents
            }
            settingsMutationEpoch.incrementAndGet()
            _homeState.update {
                it.copy(
                    agents = syncedSnapAgents,
                    hostSettings = settings,
                    profile = ProfileResponse(
                        displayName = snap.profileName.orEmpty(),
                        avatarDataUrl = snap.profileAvatarUrl
                    ),
                    mainAgentId = snapMainId,
                    isStaleSnapshot = isStale,
                    isOffline = isStale
                )
            }
        }

        refreshHomeFromHost(expectedEpoch)
    }

    private var localObserversJob: Job? = null
    private var observedHostId: String? = null

    private fun observeHostLocalTables(hostId: String) {
        if (observedHostId == hostId && localObserversJob?.isActive == true) return
        observedHostId = hostId
        localObserversJob?.cancel()
        val mirror = loadCollapsedMirror(hostId)
        _homeState.update { it.copy(sectionCollapsed = mirror) }
        localObserversJob = scope.launch {
            launch {
                db.draftDao().observeDrafts(hostId).collect { list ->
                    _draftsByAgent.value = list.associateBy { d -> d.agentId }
                }
            }
            launch {
                db.outboxDao().observeOutbox(hostId).collect { list ->
                    val counts = list.groupingBy { it.agentId }.eachCount()
                    val textCount = list.count { classifyOutboxLane(it) == OutboxLane.TEXT }
                    val uploadCount = list.count { classifyOutboxLane(it) == OutboxLane.UPLOAD }
                    _outboxLanesState.update {
                        it.copy(textQueuedCount = textCount, uploadQueuedCount = uploadCount)
                    }
                    _homeState.update { it.copy(outboxCountByAgent = counts) }
                }
            }
            launch {
                db.sectionCollapseDao().observeSections(hostId).collect { list ->
                    val fromDb = list.associate { s -> s.sectionKey to s.collapsed }
                    if (fromDb.isNotEmpty()) {
                        _homeState.update { st ->
                            val merged = mergeSectionCollapsed(st.sectionCollapsed, fromDb)
                            saveCollapsedMirror(hostId, merged)
                            st.copy(sectionCollapsed = merged)
                        }
                    }
                }
            }
        }
    }

    suspend fun refreshHomeFromHost(expectedEpoch: Long = sessionEpoch.get()) {
        refreshHomeFromHostWithResult(expectedEpoch = expectedEpoch, scheduleRetryOnFailure = true)
    }

    private suspend fun refreshHomeFromHostWithResult(
        expectedEpoch: Long = sessionEpoch.get(),
        scheduleRetryOnFailure: Boolean = true
    ): Boolean {
        if (!Storage.isPaired(context) || expectedEpoch != sessionEpoch.get()) return true
        _homeState.update { it.copy(isLoading = true) }
        try {
            coroutineScope {
                // Phase 1 (critical): fetch roster & core status first so chat entry and Home are uncontested.
                val agentsDeferred = async { api.listAgents() }
                val settingsDeferred = async { runCatching { api.getHostSettings() }.getOrNull() }
                val statusDeferred = async { runCatching { api.getConnectStatus() }.getOrNull() }
                val healthDeferred = async { runCatching { api.getHealthWithRoute() }.getOrNull() }

                val agents = agentsDeferred.await()
                val settings = settingsDeferred.await() ?: _homeState.value.hostSettings
                val status = statusDeferred.await()
                val route = healthDeferred.await()?.second

                if (expectedEpoch != sessionEpoch.get()) return@coroutineScope

                val effectiveLocale = Localize.getEffectiveLocaleCode(context)
                val localeSyncKey = "$currentHostId:$effectiveLocale"
                if (settings.osLocale != effectiveLocale && lastSyncedHostLocaleKey != localeSyncKey) {
                    lastSyncedHostLocaleKey = localeSyncKey
                    scope.launch {
                        runCatching {
                            api.setHostSettings(buildJsonObject { put("osLocale", effectiveLocale) })
                        }
                    }
                }

                val localMainRaw = localMainAgentRaw(currentHostId)
                val settingsMainId = settings.mainAgentId?.takeIf { it.isNotBlank() }
                val phase1MainId = when {
                    settingsMainId != null -> settingsMainId
                    localMainRaw == LOCAL_MAIN_CLEARED -> null
                    !localMainRaw.isNullOrBlank() -> localMainRaw
                    else -> agents.firstOrNull { it.isMain }?.id ?: _homeState.value.mainAgentId
                }
                val readAgentsToClear = ArrayList<String>()
                val cleanedAgents = agents.map {
                    val base = if (settingsMainId == null && !localMainRaw.isNullOrBlank()) {
                        it.copy(isMain = phase1MainId != null && it.id == phase1MainId)
                    } else if (settingsMainId != null) {
                        it.copy(isMain = it.id == settingsMainId)
                    } else {
                        it
                    }
                    val s = sanitizeAgentReadState(
                        ag = base,
                        activeId = activeAgentId,
                        explicitUnread = explicitlyUnreadAgents,
                        watermarks = localReadWatermarks
                    )
                    if (!s.hasUnread && s.unreadCount == 0 && s.id !in explicitlyUnreadAgents) {
                        readAgentsToClear.add(s.id)
                    }
                    s
                }
                if (readAgentsToClear.isNotEmpty()) {
                    ChatReadStateStore.updateBatch(context, currentHostId, readAgentsToClear) { _, pos ->
                        if (pos.unreadCount != 0) pos.copy(unreadCount = 0) else pos
                    }
                }

                if (status != null) {
                    syncTailcatFromConnectStatus(status)
                }
                val resolvedRouteLabel = runCatching {
                    val desc = TailcatManager.get().getRouteDescriptor(context)
                    if (desc != "direct") desc else (route ?: "direct")
                }.getOrElse { route ?: "direct" }
                hasLoadedHomeSnapshotOrRemote = true
                settingsMutationEpoch.incrementAndGet()
                _homeState.update {
                    it.copy(
                        isLoading = false,
                        isOffline = false,
                        isStaleSnapshot = false,
                        needsModel = status?.needsModel ?: it.needsModel,
                        agents = cleanedAgents,
                        hostSettings = reconcileHostSettingsNotifications(settings, localNotificationOverride(currentHostId)),
                        streamingReplies = settings.streamingReplies,
                        routeLabel = resolvedRouteLabel,
                        mainAgentId = phase1MainId
                    )
                }
                scheduleHomeSnapshotSave()

                val curActiveId = activeAgentId
                if (!curActiveId.isNullOrBlank()) {
                    val activeAg = cleanedAgents.find { it.id == curActiveId }
                    if (activeAg != null && isActiveChatTranscriptStale(activeAg, snapshotActiveEntries(curActiveId))) {
                        scope.launch { refreshActiveChat(curActiveId) }
                    }
                } else {
                    // Proactively warm up to 2 unread stale chats read-only so tapping opens instantly.
                    val staleUnread = cleanedAgents
                        .filter {
                            ((it.hasUnread || it.unreadCount > 0) &&
                                isActiveChatTranscriptStale(it, agentTranscriptCache[it.id].orEmpty())) ||
                                it.id in pendingPushRefreshAgents
                        }
                        .sortedByDescending { it.lastMessageAt ?: it.lastActivityAt }
                        .take(2)
                    staleUnread.forEach { ag ->
                        prefetchAgentTailReadOnlyIfStale(ag, ignoreStaleCheck = ag.id in pendingPushRefreshAgents)
                    }
                }

                // Phase 2 (deferred): non-critical metadata fetched after a short yield so openChat runs uncontested.
                deferredHomePhase2Job?.cancel()
                deferredHomePhase2Job = scope.launch(Dispatchers.IO) {
                    delay(200L)
                    if (expectedEpoch != sessionEpoch.get()) return@launch
                    coroutineScope {
                        val localStatusDeferred = async { runCatching { api.getLocalStatus() }.getOrNull() }
                        val profileDeferred = async { runCatching { api.getProfile() }.getOrNull() }
                        val notifsDeferred = async { runCatching { api.getNotifications() }.getOrNull() }
                        val pluginRuntimeDeferred = async {
                            runCatching { api.getPluginRuntime(activeAgentId ?: "main") }.getOrNull()
                        }
                        val mainAgentDeferred = async { runCatching { api.getMainAgentId() }.getOrNull() }
                        val traysDeferred = async { runCatching { api.listTrays() }.getOrNull() }
                        val modelSummaryDeferred = async { runCatching { api.getModelSummary() }.getOrNull() }
                        val activityInboxDeferred = async { runCatching { api.getActivityInbox(limit = 50) }.getOrNull() }

                        val localStatus = localStatusDeferred.await()
                        val fetchedProfile = profileDeferred.await()
                        val statusUser = localStatus?.user
                        val baseProfile = fetchedProfile ?: _homeState.value.profile
                        val mergedDisplayName = baseProfile.displayName.takeIf { it.isNotBlank() }
                            ?: statusUser?.displayName?.takeIf { it.isNotBlank() }
                            ?: Storage.getAccountDisplayName(context).orEmpty()
                        val mergedUsername = baseProfile.username?.takeIf { it.isNotBlank() }
                            ?: statusUser?.username?.takeIf { it.isNotBlank() }
                            ?: Storage.getAccountUsername(context).orEmpty()
                        val mergedRole = baseProfile.role?.takeIf { it.isNotBlank() }
                            ?: localStatus?.role?.takeIf { it.isNotBlank() }
                            ?: statusUser?.role?.takeIf { it.isNotBlank() }
                            ?: Storage.getAccountRole(context).orEmpty()
                        val profile = baseProfile.copy(
                            id = baseProfile.id ?: statusUser?.id,
                            displayName = mergedDisplayName,
                            username = mergedUsername.takeIf { it.isNotBlank() },
                            role = mergedRole.takeIf { it.isNotBlank() },
                            avatarDataUrl = fetchedProfile?.avatarDataUrl ?: baseProfile.avatarDataUrl
                        )
                        val notifs = notifsDeferred.await() ?: _homeState.value.notifications
                        val pluginRuntime = pluginRuntimeDeferred.await() ?: _homeState.value.pluginRuntime
                        val serverMainId = mainAgentDeferred.await()
                            ?: _homeState.value.hostSettings.mainAgentId?.takeIf { it.isNotBlank() }
                        val fetchedMainId = when {
                            serverMainId != null -> serverMainId
                            localMainRaw == LOCAL_MAIN_CLEARED -> null
                            !localMainRaw.isNullOrBlank() -> localMainRaw
                            else -> _homeState.value.agents.firstOrNull { it.isMain }?.id
                        }
                        val trays = traysDeferred.await() ?: _homeState.value.trays
                        val modelSummary = modelSummaryDeferred.await() ?: _homeState.value.modelSummary
                        val activityRes = activityInboxDeferred.await()

                        if (expectedEpoch != sessionEpoch.get()) return@coroutineScope

                        pluginRuntime?.let { PluginThemeTokenBridge.update(it.themeTokens) }
                        runCatching {
                            val uid = profile.id?.takeIf { it.isNotBlank() } ?: Storage.getAccountUserId(context).orEmpty()
                            val cid = Storage.getActiveClientDeviceId(context).orEmpty()
                            Storage.setAccountMeta(
                                context,
                                uid,
                                mergedUsername,
                                mergedDisplayName,
                                mergedRole,
                                cid
                            )
                            SavedAccountStore.upsertCurrent(
                                context = context,
                                username = mergedUsername,
                                displayName = mergedDisplayName,
                                role = mergedRole,
                                avatarDataUrl = profile.avatarDataUrl
                            )
                            if (!profile.avatarDataUrl.isNullOrBlank()) {
                                SavedAccountStore.updateAvatarForCurrent(context, profile.avatarDataUrl, clear = false)
                            }
                            ConnectionHistory.recordCurrent(context)
                        }
                        val savedAccounts = runCatching { SavedAccountStore.load(context) }.getOrDefault(_homeState.value.savedAccounts)
                        accountsMutationEpoch.incrementAndGet()
                        _homeState.update { st ->
                            val updatedAgents = if (serverMainId != null || (!localMainRaw.isNullOrBlank() && serverMainId == null)) {
                                st.agents.map { it.copy(isMain = fetchedMainId != null && it.id == fetchedMainId) }
                            } else {
                                st.agents
                            }
                            st.copy(
                                needsModel = status?.needsModel ?: localStatus?.needsModel ?: st.needsModel,
                                agents = updatedAgents,
                                profile = profile,
                                notifications = notifs,
                                pluginRuntime = pluginRuntime,
                                savedAccounts = savedAccounts,
                                mainAgentId = fetchedMainId,
                                trays = trays,
                                modelSummary = modelSummary,
                                activityInbox = activityRes?.items ?: st.activityInbox,
                                unreadActivityCount = activityRes?.unreadCount ?: st.unreadActivityCount
                            )
                        }
                        scheduleHomeSnapshotSave()
                        scope.launch(Dispatchers.IO) {
                            refreshSuggestionSettingsIfStale()
                        }
                    }
                }
            }
            return true
        } catch (e: CancellationException) {
            throw e
        } catch (e: HostHttpException) {
            settingsMutationEpoch.incrementAndGet()
            if (e.isUnauthorized) {
                _authExpiredEvents.tryEmit(Unit)
                _homeState.update { it.copy(isLoading = false, isOffline = true) }
            } else {
                val inResumeGrace = !_homeState.value.isManualReconnecting &&
                    _homeState.value.reconnectErrorMessage.isNullOrBlank() &&
                    (System.currentTimeMillis() - lastForegroundResumeAtMs) in 0L until FOREGROUND_OFFLINE_GRACE_MS
                if (inResumeGrace && AppContextHolder.isForeground()) {
                    _homeState.update { it.copy(isLoading = false) }
                    if (scheduleRetryOnFailure) {
                        scheduleForegroundRetryRefresh()
                    }
                } else {
                    _homeState.update { it.copy(isLoading = false, isOffline = true) }
                }
            }
            return false
        } catch (_: Throwable) {
            settingsMutationEpoch.incrementAndGet()
            val inResumeGrace = !_homeState.value.isManualReconnecting &&
                _homeState.value.reconnectErrorMessage.isNullOrBlank() &&
                (System.currentTimeMillis() - lastForegroundResumeAtMs) in 0L until FOREGROUND_OFFLINE_GRACE_MS
            if (inResumeGrace && AppContextHolder.isForeground()) {
                _homeState.update { it.copy(isLoading = false) }
                if (scheduleRetryOnFailure) {
                    scheduleForegroundRetryRefresh()
                }
            } else {
                _homeState.update { it.copy(isLoading = false, isOffline = true) }
            }
            return false
        }
    }

    private fun scheduleForegroundRetryRefresh(
        forceRetry: Boolean = false,
        needsHomeRetry: Boolean = true,
        needsChatRetry: Boolean = true
    ) {
        foregroundRetryRefreshJob?.cancel()
        foregroundRetryRefreshJob = scope.launch(Dispatchers.IO) {
            var pendingHome = needsHomeRetry
            var pendingChat = needsChatRetry
            try {
                for (attempt in FOREGROUND_RETRY_DELAYS_MS.indices) {
                    delay(FOREGROUND_RETRY_DELAYS_MS[attempt])
                    if (!AppContextHolder.isForeground() || !Storage.isPaired(context)) break
                    if (!forceRetry && !_homeState.value.isOffline && !pendingChat) break
                    if (attempt >= 1 && (_homeState.value.isOffline || eventStream.connectionState.value != StreamConnectionState.CONNECTED)) {
                        val freshGw = api.prepareTransportForForegroundResume(
                            longBackground = false,
                            forceProbe = true,
                            cancelInFlight = false
                        )
                        if (!freshGw.isNullOrBlank()) {
                            lastKnownGatewayUrl = freshGw
                        }
                        if (eventStream.connectionState.value != StreamConnectionState.CONNECTED) {
                            eventStream.triggerReconnect(forceRefresh = true)
                            lastEventStreamWakeAtMs = System.currentTimeMillis()
                        }
                    }
                    val curActiveId = activeAgentId
                    val (homeOk, chatOk) = coroutineScope {
                        val homeDef = if (pendingHome) {
                            async { refreshHomeFromHostWithResult(scheduleRetryOnFailure = false) }
                        } else null
                        val chatDef = if (pendingChat && !curActiveId.isNullOrBlank()) {
                            async { refreshActiveChatWithResult(curActiveId, force = true) }
                        } else null
                        (homeDef?.await() ?: true) to (chatDef?.await() ?: true)
                    }
                    if (homeOk) pendingHome = false
                    if (chatOk || curActiveId.isNullOrBlank()) pendingChat = false
                    if (!pendingHome && !pendingChat) {
                        break
                    }
                }
            } finally {
                _homeState.update {
                    if (it.isForegroundReconnecting) it.copy(isForegroundReconnecting = false) else it
                }
            }
        }
    }

    suspend fun performForegroundResumeRefresh() {
        val longBg = lastResumeWasLongBackground
        lastResumeWasLongBackground = false
        val staleSocket = lastResumeWasStaleSocket
        lastResumeWasStaleSocket = false
        val streamState = eventStream.connectionState.value
        val streamStale = eventStream.isEventsStreamStale(20_000L)
        val curActiveId = activeAgentId
        val activeNeedsPushRefresh = !curActiveId.isNullOrBlank() && curActiveId in pendingPushRefreshAgents
        val needTransportCheck = longBg || staleSocket || _homeState.value.isOffline ||
            streamState != StreamConnectionState.CONNECTED || streamStale
        if (needTransportCheck) {
            if (longBg) {
                api.cancelInFlightInteractiveCalls()
            }
            api.ensureForegroundConnectionsEvicted()
        }

        val primarySyncDone = java.util.concurrent.atomic.AtomicBoolean(false)
        foregroundSyncIndicatorJob?.cancel()
        foregroundSyncIndicatorJob = scope.launch {
            delay(FOREGROUND_SYNC_INDICATOR_DELAY_MS)
            if (!primarySyncDone.get() && AppContextHolder.isForeground()) {
                _homeState.update {
                    if (!it.isForegroundReconnecting) it.copy(isForegroundReconnecting = true) else it
                }
            }
        }

        var homeOk = false
        var chatOk = curActiveId.isNullOrBlank()
        try {
            coroutineScope {
                // Launch Home + active chat transcript fetches immediately without blocking on the Tailcat/transport probe.
                val homeDeferred = async {
                    refreshHomeFromHostWithResult(scheduleRetryOnFailure = false).also { ok ->
                        if (curActiveId.isNullOrBlank() && ok) {
                            primarySyncDone.set(true)
                            _homeState.update {
                                if (it.isForegroundReconnecting) it.copy(isForegroundReconnecting = false) else it
                            }
                        }
                    }
                }
                val chatDeferred = if (!curActiveId.isNullOrBlank()) {
                    async {
                        refreshActiveChatWithResult(
                            curActiveId,
                            force = longBg || staleSocket || activeNeedsPushRefresh
                        ).also { ok ->
                            if (ok) {
                                pendingPushRefreshAgents.remove(curActiveId)
                                primarySyncDone.set(true)
                                _homeState.update {
                                    if (it.isForegroundReconnecting) it.copy(isForegroundReconnecting = false) else it
                                }
                            }
                        }
                    }
                } else null
                val probeDeferred = if (needTransportCheck) {
                    async {
                        api.prepareTransportForForegroundResume(
                            longBackground = longBg,
                            forceProbe = longBg || staleSocket || _homeState.value.isOffline,
                            cancelInFlight = false
                        )
                    }
                } else null

                if (probeDeferred != null) {
                    val freshGateway = probeDeferred.await()
                    val prevGateway = lastKnownGatewayUrl
                    val gatewayChanged = didGatewayChange(prevGateway, freshGateway)
                    if (!freshGateway.isNullOrBlank()) {
                        lastKnownGatewayUrl = freshGateway
                    }
                    val curState = eventStream.connectionState.value
                    val shouldReconnectStream = gatewayChanged ||
                        (curState == StreamConnectionState.CONNECTED && (longBg || staleSocket || eventStream.isEventsStreamStale(20_000L))) ||
                        (curState != StreamConnectionState.CONNECTED && eventStream.isConnectAttemptStale(2_500L))
                    if (shouldReconnectStream) {
                        eventStream.triggerReconnect(forceRefresh = false)
                        lastEventStreamWakeAtMs = System.currentTimeMillis()
                    }
                    if (gatewayChanged) {
                        if (homeDeferred.isActive) homeDeferred.cancel()
                        if (chatDeferred?.isActive == true) {
                            chatDeferred.cancel()
                            api.cancelInFlightTranscriptCalls()
                        }
                        val retryHome = async { refreshHomeFromHostWithResult(scheduleRetryOnFailure = false) }
                        val retryChat = if (!curActiveId.isNullOrBlank()) {
                            async { refreshActiveChatWithResult(curActiveId, force = true) }
                        } else null
                        homeOk = retryHome.await()
                        chatOk = retryChat?.await() ?: true
                    } else {
                        homeOk = runCatching { homeDeferred.await() }.getOrDefault(false)
                        chatOk = chatDeferred?.let { runCatching { it.await() }.getOrDefault(false) } ?: true
                        if (!freshGateway.isNullOrBlank() && (!homeOk || !chatOk)) {
                            val retryHome = if (!homeOk) {
                                async { refreshHomeFromHostWithResult(scheduleRetryOnFailure = false) }
                            } else null
                            val retryChat = if (!chatOk && !curActiveId.isNullOrBlank()) {
                                async { refreshActiveChatWithResult(curActiveId, force = true) }
                            } else null
                            if (retryHome != null) homeOk = retryHome.await()
                            if (retryChat != null) chatOk = retryChat.await()
                        }
                    }
                } else {
                    homeOk = homeDeferred.await()
                    chatOk = chatDeferred?.await() ?: true
                }
            }
            primarySyncDone.set(true)
            foregroundSyncIndicatorJob?.cancel()
            if (shouldTriggerForegroundRetry(homeOk, chatOk, !curActiveId.isNullOrBlank())) {
                _homeState.update {
                    if (!it.isForegroundReconnecting) it.copy(isForegroundReconnecting = true) else it
                }
                scheduleForegroundRetryRefresh(
                    forceRetry = true,
                    needsHomeRetry = !homeOk,
                    needsChatRetry = !curActiveId.isNullOrBlank() && !chatOk
                )
            } else {
                foregroundRetryRefreshJob?.cancel()
                if (!curActiveId.isNullOrBlank()) {
                    pendingPushRefreshAgents.remove(curActiveId)
                }
                _homeState.update {
                    if (it.isForegroundReconnecting) it.copy(isForegroundReconnecting = false) else it
                }
            }
            scheduleOutboxRetrySweep(100L, ignoreBackoff = true)
        } finally {
            primarySyncDone.set(true)
            foregroundSyncIndicatorJob?.cancel()
        }
    }

    internal fun syncTailcatFromConnectStatus(status: dev.rokbot.app.data.model.ConnectStatusResponse) {
        val tc = status.tailcat ?: return
        val rawLink = tc.link?.trim().orEmpty()
        val storedLink = Storage.getTailcatLink(context).trim()
        val directFallback = Storage.getDirectFallbackUrl(context)
        if (tc.enabled && rawLink.isNotEmpty()) {
            val normalized = runCatching { TailcatManager.normalizeLink(context, rawLink) }.getOrNull() ?: return
            val linkChanged = normalized != storedLink || !Storage.isTailcatEnabled(context)
            val tm = TailcatManager.get()
            if (linkChanged) {
                if (directFallback.isNotBlank()) {
                    tm.markFallbackActive(5_000L)
                }
                Storage.setTailcatLink(context, normalized, true)
                runCatching { ConnectionHistory.recordCurrent(context) }
            }
            val token = Storage.getToken(context).orEmpty()
            if (TailcatManager.shouldUseTailcatRoute(true, Storage.isPreferTailcat(context), directFallback) &&
                dev.grokbot.local.TailcatBridge.isAvailable()
            ) {
                if (linkChanged || tm.shouldAttemptBackgroundRecovery(context)) {
                    upgradeTailcatAsync(normalized, token)
                }
            }
        } else if (!tc.enabled && rawLink.isEmpty() && directFallback.isNotBlank() && Storage.isTailcatEnabled(context)) {
            TailcatManager.get().clear()
            Storage.clearTailcatLink(context)
            api.invalidateGatewayCache()
            eventStream.triggerReconnect(forceRefresh = true)
            _homeState.update { it.copy(routeLabel = "direct") }
        }
    }

    private fun upgradeTailcatAsync(link: String, token: String) {
        TailcatManager.get().warmUpAndVerify(context, link, token) {
            api.invalidateGatewayCache()
            val routeDesc = runCatching { TailcatManager.get().getRouteDescriptor(context) }.getOrDefault("tailcat-connecting")
            _homeState.update { it.copy(routeLabel = routeDesc) }
            eventStream.triggerReconnect(forceRefresh = true)
        }
    }

    fun onAppForeground() {
        if (isAppInForeground) return
        isAppInForeground = true
        val now = System.currentTimeMillis()
        lastResumeWasLongBackground = isLongBackgroundResume(backgroundedAtMs, now)
        lastResumeWasStaleSocket = isStaleSocketResume(backgroundedAtMs, now)
        backgroundedAtMs = 0L
        lastForegroundResumeAtMs = now
        offlineGraceCheckJob?.cancel()
        foregroundSyncIndicatorJob?.cancel()
        foregroundRetryRefreshJob?.cancel()
        api.invalidateGatewayCache()
        api.cancelInFlightInteractiveCalls()
        TailcatManager.get().resetRecoveryBackoff()
        if (Storage.isPaired(context) && TailcatManager.get().shouldAttemptBackgroundRecovery(context)) {
            val link = Storage.getTailcatLink(context)
            val token = Storage.getToken(context).orEmpty()
            if (!link.isNullOrBlank()) {
                upgradeTailcatAsync(link, token)
            }
        }
        scope.launch(Dispatchers.IO) { api.onAppForeground() }
        eventStream.setForeground(true)
        lastEventStreamWakeAtMs = now
    }

    fun onAppBackground() {
        if (!isAppInForeground && backgroundedAtMs > 0L) {
            eventStream.setForeground(false)
            return
        }
        isAppInForeground = false
        backgroundedAtMs = System.currentTimeMillis()
        offlineGraceCheckJob?.cancel()
        foregroundSyncIndicatorJob?.cancel()
        foregroundRetryRefreshJob?.cancel()
        _homeState.update {
            if (it.isForegroundReconnecting) it.copy(isForegroundReconnecting = false) else it
        }
        eventStream.setForeground(false)
    }

    fun onCompletionPushReceived(agentId: String) {
        if (agentId.isBlank() || !Storage.isPaired(context)) return
        if (AppContextHolder.isForeground() && eventStream.connectionState.value == StreamConnectionState.CONNECTED) {
            return
        }
        pendingPushRefreshAgents.add(agentId)
        if (!tailPrefetchInFlight.add(agentId)) return
        tailPrefetchTimestamps[agentId] = System.currentTimeMillis()
        val expectedEpoch = sessionEpoch.get()
        scope.launch(Dispatchers.IO) {
            try {
                tailPrefetchSemaphore.withPermit {
                    if (expectedEpoch != sessionEpoch.get() || !Storage.isPaired(context)) {
                        return@withPermit
                    }
                    val fetchStartRevision = transcriptRevision.get()
                    val window = fetchReadOnlyTranscriptWindow(agentId, limit = 80) ?: return@withPermit
                    if (window.entries.isEmpty() || expectedEpoch != sessionEpoch.get()) return@withPermit
                    val merged = mergeWindowIntoTranscriptCaches(agentId, window)
                    if (merged.isEmpty()) return@withPermit
                    runCatching { persistTranscriptTail(agentId, merged) }
                    pendingPushRefreshAgents.remove(agentId)
                    if (activeAgentId == agentId) {
                        if (AppContextHolder.isForeground()) {
                            refreshActiveChat(agentId)
                        } else {
                            activeChatRefreshMutex.withLock {
                                if (activeAgentId == agentId && expectedEpoch == sessionEpoch.get()) {
                                    applyFetchedWindowToActiveChat(
                                        agentId = agentId,
                                        windowEntries = window.entries,
                                        nextBeforeSeq = window.nextBeforeSeq,
                                        threadCounts = window.threadCounts,
                                        fetchStartRevision = fetchStartRevision,
                                        markRead = false
                                    )
                                }
                            }
                        }
                    }
                }
            } finally {
                tailPrefetchInFlight.remove(agentId)
            }
        }
    }

    fun markForegroundActivityResumed() {
        val now = System.currentTimeMillis()
        if (isStaleSocketResume(backgroundedAtMs, now)) {
            lastResumeWasStaleSocket = true
        }
        if (isLongBackgroundResume(backgroundedAtMs, now)) {
            lastResumeWasLongBackground = true
            backgroundedAtMs = 0L
        } else if (lastResumeWasStaleSocket && backgroundedAtMs > 0L) {
            backgroundedAtMs = 0L
        }
        val shouldRefreshGrace = lastForegroundResumeAtMs == 0L ||
            (now - lastForegroundResumeAtMs) > 1500L ||
            _homeState.value.isOffline
        if (shouldRefreshGrace) {
            lastForegroundResumeAtMs = now
            offlineGraceCheckJob?.cancel()
            scope.launch(Dispatchers.IO) { api.onAppForeground() }
        }
        val st = eventStream.connectionState.value
        val recentlyWoke = (now - lastEventStreamWakeAtMs) in 0L until 1_500L
        if (st != StreamConnectionState.CONNECTED && (st != StreamConnectionState.CONNECTING || !recentlyWoke)) {
            eventStream.setForeground(true)
            eventStream.triggerReconnect(forceRefresh = true)
            lastEventStreamWakeAtMs = now
        }
    }

    fun onTransportChanged(recovered: Boolean) {
        api.invalidateGatewayCache()
        scope.launch(Dispatchers.IO) {
            runCatching { api.okHttpClient.connectionPool.evictAll() }
            runCatching { RokBotApp.evictImageConnections() }
            val nextGateway = api.resolveGatewayUrl(forceRefresh = true)
            val gatewayChanged = !nextGateway.isNullOrBlank() && nextGateway != lastKnownGatewayUrl
            if (!nextGateway.isNullOrBlank()) {
                lastKnownGatewayUrl = nextGateway
            }
            if (!recovered || gatewayChanged) {
                api.cancelInFlightInteractiveCalls()
            }
            if (!recovered || gatewayChanged || eventStream.connectionState.value != StreamConnectionState.CONNECTED || eventStream.isEventsStreamStale(15_000L)) {
                eventStream.triggerReconnect(forceRefresh = false)
                lastEventStreamWakeAtMs = System.currentTimeMillis()
            }
            if (recovered && AppContextHolder.isForeground() && Storage.isPaired(context)) {
                scheduleOutboxRetrySweep(100L, ignoreBackoff = true)
                val curActiveId = activeAgentId
                lastForegroundResumeAtMs = System.currentTimeMillis()
                coroutineScope {
                    launch { runCatching { refreshHomeFromHost() } }
                    if (!curActiveId.isNullOrBlank()) {
                        launch { runCatching { refreshActiveChat(curActiveId, force = true) } }
                    }
                }
            }
        }
    }

    private fun scheduleHomeSnapshotSave() {
        snapshotSaveJob?.cancel()
        snapshotSaveJob = scope.launch {
            delay(400)
            val st = _homeState.value
            val hostId = currentHostId
            val now = System.currentTimeMillis()
            ColdStartRosterCache.writeSync(
                context,
                ColdStartRosterSnapshot(
                    hostId = hostId,
                    agents = st.agents,
                    hostSettings = st.hostSettings,
                    profileName = st.profile.displayName,
                    profileAvatarUrl = st.profile.avatarDataUrl,
                    savedAt = now
                )
            )
            val localDeck = WidgetDeckLocalBuilder.build(
                agents = st.agents,
                pinnedIds = st.hostSettings.pinnedAgentIds,
                isPaired = st.isPaired,
                nowMs = now,
                userTaskHints = lastUserTaskHints
            )
            val existingDeck = WidgetDeckStore.load(context)
            val skipLocalOverwrite =
                (localDeck.items.isEmpty() && existingDeck != null && existingDeck.items.isNotEmpty()) ||
                    (existingDeck != null && existingDeck.items.size > 1 && localDeck.items.size <= 1)
            if (!skipLocalOverwrite) {
                WidgetDeckStore.applyAndSaveFreshDeck(
                    context = context,
                    fresh = localDeck,
                    nowMs = now,
                    allowAdvanceRotation = false
                )
            }
            RokBotStatusWidgetProvider.requestRefresh(context)
            RokBotSmartWidgetUpdater.requestRefresh(context)
            if (st.isPaired) {
                launch {
                    val detectedCtx = WidgetDeckContextDetector.detectContext(context, now)
                    val remoteDeck = api.getWidgetDeck(context = detectedCtx)
                    if (remoteDeck != null && remoteDeck.items.isNotEmpty()) {
                        WidgetDeckStore.applyAndSaveFreshDeck(
                            context = context,
                            fresh = remoteDeck.copy(isPaired = true),
                            nowMs = now,
                            allowAdvanceRotation = false
                        )
                        RokBotSmartWidgetUpdater.requestRefresh(context)
                    }
                }
            }
            val entity = buildBoundedHomeSnapshotEntity(
                hostId = hostId,
                agents = st.agents,
                hostSettings = st.hostSettings,
                profileName = st.profile.displayName,
                profileAvatarUrl = st.profile.avatarDataUrl,
                savedAt = now,
                json = json
            )
            if (entity != null) {
                runCatching { db.homeSnapshotDao().upsertSnapshot(entity) }
            } else {
                runCatching { db.homeSnapshotDao().deleteForHost(hostId) }
            }
        }
    }

    fun refreshWidgetDeckNow(reason: String = "audio_route") {
        widgetAudioRefreshJob?.cancel()
        widgetAudioRefreshJob = scope.launch {
            delay(400L)
            if (!Storage.isPaired(context)) return@launch
            val now = System.currentTimeMillis()
            val detectedCtx = WidgetDeckContextDetector.detectContext(context, now)
            val remoteDeck = api.getWidgetDeck(context = detectedCtx)
            if (remoteDeck != null && remoteDeck.items.isNotEmpty()) {
                WidgetDeckStore.applyAndSaveFreshDeck(
                    context = context,
                    fresh = remoteDeck.copy(isPaired = true),
                    nowMs = now,
                    allowAdvanceRotation = false
                )
                RokBotSmartWidgetUpdater.requestRefresh(context)
            }
        }
    }

    suspend fun refreshTrays() {
        val next = runCatching { api.listTrays() }.getOrNull() ?: return
        _homeState.update { it.copy(trays = next) }
    }

    suspend fun refreshModelSummary(): ModelSummaryResponse? {
        val next = runCatching { api.getModelSummary() }.getOrNull() ?: return null
        _homeState.update { it.copy(modelSummary = next) }
        return next
    }

    suspend fun refreshActivityInbox(): ActivityInboxResponse? {
        val res = runCatching { api.getActivityInbox(limit = 50) }.getOrNull() ?: return null
        _homeState.update {
            it.copy(
                activityInbox = res.items,
                unreadActivityCount = res.unreadCount
            )
        }
        return res
    }

    suspend fun markAllActivityInboxRead(): Result<Unit> = runCatching {
        api.markAllActivityInboxRead()
        val now = System.currentTimeMillis()
        _homeState.update { st ->
            st.copy(
                activityInbox = st.activityInbox.map { item ->
                    if (item.status == "unread") item.copy(status = "read", readAtMs = item.readAtMs ?: now, updatedAtMs = now)
                    else item
                },
                unreadActivityCount = 0
            )
        }
    }

    suspend fun setActivityInboxState(
        itemId: String,
        state: String,
        resolution: String? = null
    ): Result<Unit> = runCatching {
        api.setActivityInboxState(itemId, state, resolution)
        val now = System.currentTimeMillis()
        _homeState.update { st ->
            val updated = st.activityInbox.map { item ->
                if (item.id == itemId) {
                    item.copy(
                        status = state,
                        readAtMs = if (state == "read" || state == "resolved") (item.readAtMs ?: now) else item.readAtMs,
                        resolvedAtMs = if (state == "resolved") now else if (state == "unread") null else item.resolvedAtMs,
                        updatedAtMs = now
                    )
                } else {
                    item
                }
            }
            st.copy(
                activityInbox = updated,
                unreadActivityCount = updated.count { it.status == "unread" }
            )
        }
    }

    suspend fun rerunAutomationFromCard(automationId: String): Result<Unit> = runCatching {
        api.rerunAutomationFromCard(automationId)
    }

    fun dismissVoiceCallNudge(agentId: String) {
        if (agentId.isBlank()) return
        _homeState.update { st ->
            if (!st.voiceCallNudges.containsKey(agentId)) st
            else st.copy(voiceCallNudges = st.voiceCallNudges - agentId)
        }
    }

    suspend fun switchBotModelRoute(
        agentId: String,
        profileId: String?,
        effort: String? = null
    ): Result<SetBotModelRouteResponse> = runCatching {
        val res = api.switchBotModelRoute(agentId, profileId, effort)
        _homeState.update { st ->
            val current = st.modelSummary ?: return@update st
            val nextBotRoutes = current.botRoutes.toMutableMap()
            val updatedRoute = res.route
            if (updatedRoute == null || profileId.isNullOrBlank()) {
                nextBotRoutes.remove(agentId)
            } else {
                nextBotRoutes[agentId] = updatedRoute
            }
            st.copy(
                modelSummary = current.copy(
                    revision = res.revision.ifBlank { current.revision },
                    botRoutes = nextBotRoutes
                )
            )
        }
        res
    }

    suspend fun switchBotVoiceModelRoute(
        agentId: String,
        profileId: String?,
        effort: String? = null
    ): Result<SetBotVoiceModelRouteResponse> = runCatching {
        val res = api.switchBotVoiceModelRoute(agentId, profileId, effort)
        _homeState.update { st ->
            val current = st.modelSummary ?: return@update st
            val nextBotVoiceRoutes = current.botVoiceRoutes.toMutableMap()
            val updatedRoute = res.route
            if (updatedRoute == null || profileId.isNullOrBlank()) {
                nextBotVoiceRoutes.remove(agentId)
            } else {
                nextBotVoiceRoutes[agentId] = updatedRoute
            }
            st.copy(
                modelSummary = current.copy(
                    revision = res.revision.ifBlank { current.revision },
                    botVoiceRoutes = nextBotVoiceRoutes
                )
            )
        }
        res
    }

    suspend fun switchDefaultModelRoute(
        profileId: String?,
        effort: String? = null
    ): Result<SetDefaultModelRouteResponse> = runCatching {
        val res = api.switchDefaultModelRoute(profileId, effort)
        _homeState.update { st ->
            val current = st.modelSummary ?: return@update st
            st.copy(
                modelSummary = current.copy(
                    revision = res.revision.ifBlank { current.revision },
                    defaultRoute = res.defaultRoute ?: current.defaultRoute
                )
            )
        }
        res
    }

    suspend fun dismissTray(trayId: String) {
        api.dismissTray(trayId)
        _homeState.update { st -> st.copy(trays = st.trays.filterNot { it.id == trayId }) }
    }

    suspend fun clearTrays() {
        api.clearTrays()
        _homeState.update { it.copy(trays = emptyList()) }
    }

    private fun localMainAgentKey(hostId: String): String =
        "local_main_agent_${hostId.ifBlank { "default" }}"

    private fun localMainAgentRaw(hostId: String = currentHostId): String? =
        runCatching { Storage.getStringPref(context, localMainAgentKey(hostId), "") }
            .getOrDefault("")
            .trim()
            .takeIf { it.isNotEmpty() }

    private fun saveLocalMainAgentOverride(raw: String?, hostId: String = currentHostId) {
        runCatching { Storage.setStringPref(context, localMainAgentKey(hostId), raw.orEmpty()) }
    }

    suspend fun setMainAgent(agentId: String?) {
        val normalized = agentId?.trim()?.takeIf { it.isNotBlank() }
        val resolved = try {
            val fromHost = api.setMainAgentId(normalized)
            saveLocalMainAgentOverride(null)
            fromHost
        } catch (e: HostHttpException) {
            if (e.statusCode in setOf(400, 404, 405, 422, 501)) {
                saveLocalMainAgentOverride(normalized ?: LOCAL_MAIN_CLEARED)
                normalized
            } else {
                throw e
            }
        }
        _homeState.update { st ->
            st.copy(
                mainAgentId = resolved,
                agents = st.agents.map { ag -> ag.copy(isMain = resolved != null && ag.id == resolved) }
            )
        }
        scheduleHomeSnapshotSave()
    }

    // ---- Section Collapse ----

    private fun collapsedMirrorKey(hostId: String): String = "section_collapsed_mirror_$hostId"

    private fun loadCollapsedMirror(hostId: String): Map<String, Boolean> {
        val raw = runCatching { Storage.getStringPref(context, collapsedMirrorKey(hostId), "") }.getOrDefault("")
        if (raw.isBlank()) return emptyMap()
        return runCatching { json.decodeFromString<Map<String, Boolean>>(raw) }.getOrDefault(emptyMap())
    }

    private fun saveCollapsedMirror(hostId: String, map: Map<String, Boolean>) {
        runCatching { Storage.setStringPref(context, collapsedMirrorKey(hostId), json.encodeToString(map)) }
    }

    fun isSectionCollapsed(key: HomeGroupKey, count: Int): Boolean {
        return _homeState.value.sectionCollapsed[key.name.lowercase()] == true
    }

    fun toggleSectionCollapsed(key: HomeGroupKey, currentCollapsed: Boolean) {
        toggleCustomSectionCollapsed(key.name.lowercase(), currentCollapsed)
    }

    fun isCustomSectionCollapsed(sectionKey: String, defaultCollapsed: Boolean = false): Boolean {
        return _homeState.value.sectionCollapsed[sectionKey] ?: defaultCollapsed
    }

    fun toggleCustomSectionCollapsed(sectionKey: String, currentCollapsed: Boolean) {
        val normalizedKey = sectionKey
        val hostId = currentHostId
        var next = !currentCollapsed
        var nextMap: Map<String, Boolean> = emptyMap()
        _homeState.update { st ->
            val current = st.sectionCollapsed[normalizedKey] ?: currentCollapsed
            next = !current
            nextMap = st.sectionCollapsed + (normalizedKey to next)
            st.copy(sectionCollapsed = nextMap)
        }
        saveCollapsedMirror(hostId, nextMap)
        scope.launch {
            db.sectionCollapseDao().upsertSection(
                SectionCollapseEntity(
                    collapseKey = HostKeyHelper.scopedKey(hostId, normalizedKey),
                    hostId = hostId,
                    sectionKey = normalizedKey,
                    collapsed = next
                )
            )
        }
    }

    // ---- Sidebar Custom BOT Sections ----

    suspend fun saveSidebarSections(sections: List<SidebarSection>): HostSettings {
        val normalized = sections.mapNotNull { sec ->
            val cleanTitle = SidebarSection.normalizeTitle(sec.title.ifBlank { sec.name })
            if (cleanTitle.isEmpty()) return@mapNotNull null
            sec.copy(name = cleanTitle, title = cleanTitle, agentIds = sec.agentIds.distinct())
        }
        val before = _homeState.value.hostSettings
        settingsMutationEpoch.incrementAndGet()
        _homeState.update { it.copy(hostSettings = it.hostSettings.copy(sidebarSections = normalized)) }
        val patch = buildJsonObject {
            putJsonArray("sidebarSections") {
                normalized.forEach { sec ->
                    addJsonObject {
                        put("id", sec.id)
                        put("name", sec.displayTitle)
                        put("title", sec.displayTitle)
                        putJsonArray("agentIds") { sec.agentIds.forEach { add(it) } }
                        put("collapsed", sec.collapsed)
                    }
                }
            }
        }
        return try {
            val updated = api.setHostSettings(patch)
            val reconciled = when {
                normalized.isEmpty() -> updated.copy(sidebarSections = emptyList())
                updated.sidebarSections.isEmpty() -> updated.copy(sidebarSections = normalized)
                else -> updated
            }
            settingsMutationEpoch.incrementAndGet()
            _homeState.update { it.copy(hostSettings = reconciled) }
            scheduleHomeSnapshotSave()
            reconciled
        } catch (e: Throwable) {
            settingsMutationEpoch.incrementAndGet()
            _homeState.update { it.copy(hostSettings = before) }
            throw e
        }
    }

    suspend fun createSidebarSection(name: String, agentIds: List<String>): SidebarSection {
        val cleanTitle = SidebarSection.normalizeTitle(name)
        val id = "sec-${UUID.randomUUID().toString().take(8)}"
        val newSec = SidebarSection(
            id = id,
            name = cleanTitle,
            title = cleanTitle,
            agentIds = agentIds.distinct(),
            collapsed = false
        )
        val current = _homeState.value.hostSettings.sidebarSections
        // Remove newly-assigned agents from previous sections so each Bot belongs to one custom group
        val cleaned = current.map { sec ->
            sec.copy(agentIds = sec.agentIds.filterNot { it in agentIds })
        }
        saveSidebarSections(cleaned + newSec)
        return newSec
    }

    suspend fun renameSidebarSection(sectionId: String, newName: String) {
        val cleanTitle = SidebarSection.normalizeTitle(newName)
        if (cleanTitle.isEmpty()) return
        val updated = _homeState.value.hostSettings.sidebarSections.map { sec ->
            if (sec.id == sectionId) sec.copy(name = cleanTitle, title = cleanTitle) else sec
        }
        saveSidebarSections(updated)
    }

    suspend fun updateSidebarSectionAgents(sectionId: String, agentIds: List<String>) {
        val distinct = agentIds.distinct()
        val updated = _homeState.value.hostSettings.sidebarSections.map { sec ->
            if (sec.id == sectionId) {
                sec.copy(agentIds = distinct)
            } else {
                sec.copy(agentIds = sec.agentIds.filterNot { it in distinct })
            }
        }
        saveSidebarSections(updated)
    }

    suspend fun deleteSidebarSection(sectionId: String) {
        val updated = _homeState.value.hostSettings.sidebarSections.filterNot { it.id == sectionId }
        saveSidebarSections(updated)
        val hostId = currentHostId
        val pruneKeys = setOf("bot_sec_$sectionId", "sec_$sectionId", "sec:$sectionId", sectionId)
        var nextMap: Map<String, Boolean> = emptyMap()
        _homeState.update { st ->
            nextMap = st.sectionCollapsed.filterKeys { it !in pruneKeys }
            st.copy(sectionCollapsed = nextMap)
        }
        saveCollapsedMirror(hostId, nextMap)
        for (k in pruneKeys) {
            db.sectionCollapseDao().deleteSectionByKey(hostId, k)
            db.sectionCollapseDao().deleteSection(HostKeyHelper.scopedKey(hostId, k))
        }
    }

    suspend fun moveAgentToSection(agentId: String, targetSectionId: String?) {
        val updated = _homeState.value.hostSettings.sidebarSections.map { sec ->
            val without = sec.agentIds.filterNot { it == agentId }
            if (sec.id == targetSectionId) {
                sec.copy(agentIds = without + agentId)
            } else {
                sec.copy(agentIds = without)
            }
        }
        saveSidebarSections(updated)
    }

    fun updateAgentAvatarLocal(agentId: String, updated: AgentSummary?) {
        _homeState.update { st ->
            st.copy(
                agents = st.agents.map { a ->
                    if (a.id != agentId) a
                    else if (updated != null) {
                        a.copy(
                            avatarUrl = updated.avatarUrl,
                            avatarDataUrl = updated.avatarDataUrl,
                            avatarVersion = updated.avatarVersion ?: System.currentTimeMillis().toString()
                        )
                    } else {
                        a.copy(avatarUrl = null, avatarDataUrl = null, avatarVersion = null)
                    }
                }
            )
        }
        scheduleHomeSnapshotSave()
    }

    // ---- Home Agent Actions ----

    suspend fun togglePinAgent(agentId: String) {
        val current = _homeState.value.hostSettings.pinnedAgentIds
        val updated = if (agentId in current) current - agentId else current + agentId
        val patch = buildJsonObject {
            putJsonArray("pinnedAgentIds") { updated.forEach { add(it) } }
        }
        val newSettings = api.setHostSettings(patch)
        settingsMutationEpoch.incrementAndGet()
        _homeState.update { it.copy(hostSettings = newSettings) }
        scheduleHomeSnapshotSave()
    }

    suspend fun setAgentUnread(agentId: String, unread: Boolean) {
        if (unread) {
            explicitlyUnreadAgents.add(agentId)
            localReadWatermarks.remove(agentId)
            api.setAgentUnread(agentId, true)
        } else {
            explicitlyUnreadAgents.remove(agentId)
            val agentLastAt = _homeState.value.agents.find { it.id == agentId }?.lastMessageAt ?: 0L
            val watermark = maxOf(System.currentTimeMillis(), agentLastAt)
            localReadWatermarks[agentId] = maxOf(watermark, localReadWatermarks[agentId] ?: 0L)
            api.markAgentRead(agentId)
            runCatching { api.markAgentViewed(agentId) }
        }
        val clearWatermark = if (unread) 0L else (localReadWatermarks[agentId] ?: System.currentTimeMillis())
        _homeState.update { st ->
            st.copy(
                agents = st.agents.map {
                    if (it.id == agentId) {
                        it.copy(
                            hasUnread = unread,
                            unreadCount = if (unread) maxOf(1, it.unreadCount) else 0,
                            lastViewedAt = if (unread) it.lastViewedAt else maxOf(it.lastViewedAt, clearWatermark)
                        )
                    } else it
                }
            )
        }
        ChatReadStateStore.update(context, currentHostId, agentId) { pos ->
            pos.copy(unreadCount = if (unread) maxOf(1, pos.unreadCount) else 0)
        }
        scheduleHomeSnapshotSave()
    }

    suspend fun setAgentNotify(agentId: String, enabled: Boolean) {
        api.setAgentNotifyOnUpdates(agentId, enabled)
        _homeState.update { st ->
            st.copy(agents = st.agents.map { if (it.id == agentId) it.copy(notifyOnUpdatesEnabled = enabled) else it })
        }
    }

    private suspend fun setAgentHidden(agentId: String, hidden: Boolean) {
        val prevHidden = _homeState.value.agents.find { it.id == agentId }?.isHiddenFromSidebar
        _homeState.update { st ->
            st.copy(agents = st.agents.map { if (it.id == agentId) it.copy(isHiddenFromSidebar = hidden) else it })
        }
        try {
            api.setAgentHiddenFromSidebar(agentId, hidden)
            scheduleHomeSnapshotSave()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            if (prevHidden != null) {
                _homeState.update { st ->
                    st.copy(agents = st.agents.map { if (it.id == agentId) it.copy(isHiddenFromSidebar = prevHidden) else it })
                }
            }
            throw e
        }
    }

    suspend fun hideAgent(agentId: String) {
        setAgentHidden(agentId, true)
    }

    suspend fun unhideAgent(agentId: String) {
        setAgentHidden(agentId, false)
    }

    private suspend fun checkAgentStillExistsOnHost(agentId: String): Boolean? {
        val first = runCatching { api.listAgents() }.getOrNull()
        if (first != null) {
            if (first.none { it.id == agentId }) return false
            delay(1500L)
            val second = runCatching { api.listAgents() }.getOrNull()
            return if (second != null) second.any { it.id == agentId } else true
        }
        delay(1500L)
        val retry = runCatching { api.listAgents() }.getOrNull()
        return retry?.any { it.id == agentId }
    }

    suspend fun deleteAgent(agentId: String) {
        val previousAgents = _homeState.value.agents
        _homeState.update { st -> st.copy(agents = st.agents.filterNot { it.id == agentId }) }
        try {
            val res = api.deleteAgents(listOf(agentId))
            if (agentId in res.refusedAgentIds || agentId in res.failedAgentIds) {
                _homeState.update { it.copy(agents = previousAgents) }
                throw IllegalStateException("Host refused or failed to delete bot")
            }
            purgeAgentLocalState(agentId)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Throwable) {
            val mayHaveSucceeded = e is java.net.SocketTimeoutException ||
                e is java.io.IOException ||
                (e is HostHttpException && e.statusCode in setOf(502, 504))
            if (mayHaveSucceeded && checkAgentStillExistsOnHost(agentId) == false) {
                purgeAgentLocalState(agentId)
                return
            }
            _homeState.update { it.copy(agents = previousAgents) }
            throw e
        }
    }

    suspend fun createBot(
        name: String,
        title: String?,
        description: String?,
        avatarShape: String? = null,
        avatarColor: String? = null,
        avatarStyle: String? = null,
        instructions: String? = null,
        templateId: String? = null
    ): AgentSummary {
        val res = if (!templateId.isNullOrBlank()) {
            try {
                api.createAgentFromTemplate(
                    templateId = templateId,
                    name = name,
                    title = title,
                    description = description,
                    instructions = instructions,
                    avatarShape = avatarShape,
                    avatarColor = avatarColor,
                    avatarStyle = avatarStyle
                )
            } catch (e: HostHttpException) {
                if (e.statusCode == 404 || e.statusCode == 501) {
                    api.createAgent(name, title, description, avatarShape, avatarColor, avatarStyle, instructions)
                } else {
                    throw e
                }
            }
        } else {
            api.createAgent(name, title, description, avatarShape, avatarColor, avatarStyle, instructions)
        }
        val created = res.agent.let { a ->
            a.copy(
                avatarShape = if (a.avatarShape.isBlank() || a.avatarShape == "circle") avatarShape ?: a.avatarShape else a.avatarShape,
                avatarColor = a.avatarColor.ifBlank { avatarColor.orEmpty() },
                avatarStyle = a.avatarStyle ?: avatarStyle
            )
        }
        _homeState.update { st ->
            val without = st.agents.filterNot { it.id == created.id }
            st.copy(agents = listOf(created) + without)
        }
        scheduleHomeSnapshotSave()
        return created
    }

    suspend fun markAllAgentsRead() {
        val now = System.currentTimeMillis()
        explicitlyUnreadAgents.clear()
        val watermarksById = HashMap<String, Long>()
        _homeState.value.agents.forEach { ag ->
            val wm = maxOf(localReadWatermarks[ag.id] ?: 0L, ag.lastMessageAt ?: 0L, ag.sortTimestamp, now)
            localReadWatermarks[ag.id] = wm
            watermarksById[ag.id] = wm
            ChatReadStateStore.update(context, currentHostId, ag.id) { pos ->
                if (pos.unreadCount != 0) pos.copy(unreadCount = 0) else pos
            }
        }
        _homeState.update { st ->
            st.copy(
                agents = st.agents.map { ag ->
                    val wm = watermarksById[ag.id] ?: now
                    if (ag.hasUnread || ag.unreadCount > 0 || ag.lastViewedAt < wm) {
                        ag.copy(hasUnread = false, unreadCount = 0, lastViewedAt = maxOf(ag.lastViewedAt, wm))
                    } else ag
                }
            )
        }
        scheduleHomeSnapshotSave()
        runCatching { api.markAllAgentsRead() }
    }

    suspend fun createGroup(name: String?, memberAgentIds: List<String>): AgentSummary {
        val res = api.createGroup(name, memberAgentIds)
        val created = if (res.agent.memberIds.isEmpty()) res.agent.copy(memberIds = memberAgentIds, isGroup = true) else res.agent
        _homeState.update { st ->
            val without = st.agents.filterNot { it.id == created.id }
            st.copy(agents = listOf(created) + without)
        }
        scheduleHomeSnapshotSave()
        return created
    }

    // ---- Global notifications & Notification Center ----

    private fun localNotifOverrideKey(hostId: String): String =
        "local_notif_enabled_override_${hostId.ifBlank { "default" }}"

    private fun localNotificationOverride(hostId: String = currentHostId): Boolean? {
        return when (runCatching { Storage.getStringPref(context, localNotifOverrideKey(hostId), "") }.getOrDefault("")) {
            "1" -> true
            "0" -> false
            else -> null
        }
    }

    private fun saveLocalNotificationOverride(enabled: Boolean?, hostId: String = currentHostId) {
        val encoded = when (enabled) {
            true -> "1"
            false -> "0"
            null -> ""
        }
        runCatching { Storage.setStringPref(context, localNotifOverrideKey(hostId), encoded) }
    }

    fun syncLocalNotificationPreference(enabled: Boolean) {
        saveLocalNotificationOverride(enabled)
        runCatching { Storage.setBackgroundNotificationsEnabled(context, enabled) }
        settingsMutationEpoch.incrementAndGet()
        _homeState.update {
            it.copy(hostSettings = it.hostSettings.copy(notifications = NotificationsSettings(isEnabled = enabled)))
        }
        scheduleHomeSnapshotSave()
    }

    suspend fun setGlobalNotificationsEnabled(enabled: Boolean): HostSettings {
        val before = _homeState.value.hostSettings
        val beforeOverride = localNotificationOverride()
        val beforeBg = runCatching { Storage.isBackgroundNotificationsEnabled(context) }.getOrDefault(true)
        saveLocalNotificationOverride(enabled)
        runCatching { Storage.setBackgroundNotificationsEnabled(context, enabled) }
        val optimistic = before.copy(notifications = NotificationsSettings(isEnabled = enabled))
        settingsMutationEpoch.incrementAndGet()
        _homeState.update { it.copy(hostSettings = optimistic) }
        scheduleHomeSnapshotSave()
        runCatching { NotificationService.sync(context, enabled) }
        return try {
            val updated = api.setHostSettings(buildJsonObject {
                putJsonObject("notifications") { put("isEnabled", enabled) }
            })
            val reconciled = if (updated.notifications.isEnabled == enabled) {
                // Host persisted the change natively; clear the local compatibility override.
                saveLocalNotificationOverride(null)
                updated
            } else {
                // Some legacy/member Hosts echo a stale desktop-notification flag; keep user intent locally.
                updated.copy(notifications = NotificationsSettings(isEnabled = enabled))
            }
            settingsMutationEpoch.incrementAndGet()
            _homeState.update { it.copy(hostSettings = reconciled) }
            scheduleHomeSnapshotSave()
            reconciled
        } catch (e: HostHttpException) {
            if (e.statusCode in setOf(400, 403, 404, 405, 501)) {
                // Legacy Host rejects or forbids host-level notifications patch: keep local Android notification state cleanly.
                optimistic
            } else {
                saveLocalNotificationOverride(beforeOverride)
                runCatching { Storage.setBackgroundNotificationsEnabled(context, beforeBg) }
                settingsMutationEpoch.incrementAndGet()
                _homeState.update { it.copy(hostSettings = before) }
                scheduleHomeSnapshotSave()
                runCatching { NotificationService.sync(context, true) }
                throw e
            }
        } catch (e: Throwable) {
            saveLocalNotificationOverride(beforeOverride)
            runCatching { Storage.setBackgroundNotificationsEnabled(context, beforeBg) }
            settingsMutationEpoch.incrementAndGet()
            _homeState.update { it.copy(hostSettings = before) }
            scheduleHomeSnapshotSave()
            runCatching { NotificationService.sync(context, true) }
            throw e
        }
    }

    suspend fun refreshNotifications() {
        val list = api.getNotifications()
        _homeState.update { it.copy(notifications = list) }
    }

    suspend fun markNotificationsReadAll() {
        markAllNotificationsRead()
        runCatching { api.markNotificationsReadAll() }
    }

    suspend fun clearNotifications(): Int {
        val before = _homeState.value
        markAllNotificationsRead()
        _homeState.update { it.copy(notifications = emptyList(), unreadNotificationCount = 0) }
        return try {
            val cleared = api.deleteNotifications()
            runCatching { Storage.onNotificationsCleared(context) }
            cleared
        } catch (e: Throwable) {
            _homeState.update { it.copy(notifications = before.notifications, unreadNotificationCount = before.unreadNotificationCount) }
            throw e
        }
    }

    suspend fun sendTestNotification(agentId: String? = null) {
        api.sendTestPush(agentId)
    }

    // ---- Reactions & feedback (optimistic + RPC + SSE reconciliation) ----

    fun currentUserId(): String =
        Storage.getAccountUserId(context)?.takeIf { it.isNotBlank() } ?: "me"

    /**
     * Optimistically toggles the current user's [emoji] reaction on [entryId], syncs through
     * `reactToMessage`, and rolls back on failure. A later SSE `transcript` `updated` frame carrying
     * the persisted entry reconciles the final state.
     */
    suspend fun toggleReaction(agentId: String, entryId: String, emoji: String): Result<Map<String, List<String>>> {
        val uid = currentUserId()
        val previous: Map<String, List<String>>?
        synchronized(pendingEntriesLock) {
            val existing = pendingTranscriptMap[entryId]
            previous = existing?.reactions
            if (existing != null) {
                pendingTranscriptMap[entryId] = existing.copy(
                    reactions = TranscriptNormalizer.toggleReaction(existing.reactions, emoji, uid)
                )
                recordEntryRevisionLocked(agentId, entryId)
            }
        }
        if (activeAgentId == agentId) flushTranscriptState(agentId)
        return try {
            val res = api.reactToMessage(agentId, entryId, emoji, "toggle")
            synchronized(pendingEntriesLock) {
                val existing = pendingTranscriptMap[entryId]
                if (existing != null) {
                    pendingTranscriptMap[entryId] = existing.copy(reactions = res.reactions)
                    recordEntryRevisionLocked(agentId, entryId)
                }
            }
            if (activeAgentId == agentId) flushTranscriptState(agentId)
            Result.success(res.reactions)
        } catch (e: Throwable) {
            synchronized(pendingEntriesLock) {
                val existing = pendingTranscriptMap[entryId]
                if (existing != null) {
                    pendingTranscriptMap[entryId] = existing.copy(reactions = previous)
                    recordEntryRevisionLocked(agentId, entryId)
                }
            }
            if (activeAgentId == agentId) flushTranscriptState(agentId)
            Result.failure(e)
        }
    }

    suspend fun voteFeedback(agentId: String, entryId: String, vote: String?): Result<Unit> {
        val previous: String?
        synchronized(pendingEntriesLock) {
            val existing = pendingTranscriptMap[entryId]
            previous = existing?.feedback
            if (existing != null) {
                val next = if (existing.feedback == vote) null else vote
                pendingTranscriptMap[entryId] = existing.copy(feedback = next)
                recordEntryRevisionLocked(agentId, entryId)
            }
        }
        if (activeAgentId == agentId) flushTranscriptState(agentId)
        return runCatching { api.voteFeedback(agentId, entryId, vote) }.onFailure {
            synchronized(pendingEntriesLock) {
                val existing = pendingTranscriptMap[entryId]
                if (existing != null) {
                    pendingTranscriptMap[entryId] = existing.copy(feedback = previous)
                    recordEntryRevisionLocked(agentId, entryId)
                }
            }
            if (activeAgentId == agentId) flushTranscriptState(agentId)
        }
    }

    /**
     * Optimistically settles a `widget` or `user-form` card locally so both the chat footer
     * ("等待你的确认") and the Home roster pending badge clear immediately even when the Host
     * doesn't echo an SSE update frame right away.
     */
    fun markFormSettledLocally(
        agentId: String,
        entryId: String,
        isUserForm: Boolean,
        dismissed: Boolean,
        respondedValue: JsonElement? = null,
        formResolution: JsonElement? = null
    ) {
        val settledFormRes = formResolution ?: if (isUserForm && dismissed) {
            buildJsonObject { put("status", "dismissed") }
        } else {
            null
        }
        fun transform(existing: TranscriptEntry): TranscriptEntry = existing.copy(
            widgetDismissed = if (dismissed) true else existing.widgetDismissed,
            respondedValue = respondedValue ?: existing.respondedValue,
            formResolution = settledFormRes ?: existing.formResolution,
            resolved = true
        )

        val updatedEntries: List<TranscriptEntry>
        synchronized(pendingEntriesLock) {
            if (activeAgentId == agentId) {
                val existing = pendingTranscriptMap[entryId]
                if (existing != null) {
                    pendingTranscriptMap[entryId] = transform(existing)
                    recordEntryRevisionLocked(agentId, entryId)
                }
                updatedEntries = sortTranscriptEntries(pendingTranscriptMap.values)
            } else {
                val cached = agentTranscriptCache[agentId].orEmpty()
                updatedEntries = cached.map { if (it.id == entryId) transform(it) else it }
            }
        }
        if (updatedEntries.isNotEmpty()) {
            cacheTranscriptTail(agentId, updatedEntries.filterNot { it.id.startsWith("local-") }.takeLast(80))
            if (activeAgentId == agentId) {
                flushTranscriptState(agentId)
            }
            val tail = updatedEntries.filterNot { it.id.startsWith("local-") }.takeLast(80)
            scope.launch { runCatching { persistTranscriptTail(agentId, tail) } }
        }
        val nextPending = TranscriptNormalizer.computePendingAction(updatedEntries)
        _homeState.update { st ->
            st.copy(
                agents = st.agents.map { ag ->
                    if (ag.id == agentId) {
                        ag.copy(
                            pendingAction = nextPending,
                            awaitingUserResponse = if (nextPending == null) null else ag.awaitingUserResponse
                        )
                    } else ag
                }
            )
        }
        scheduleHomeSnapshotSave()
    }

    /**
     * Optimistically resolves an approval card locally so the footer status ("等待你的确认")
     * and Home roster pending indicator clear immediately after a successful approval RPC.
     */
    fun markApprovalResolvedLocally(
        agentId: String,
        entryId: String,
        approvalType: String,
        decision: String
    ) {
        val nextStatus = when (decision.lowercase()) {
            "deny", "denied", "reject", "rejected", "cancel", "cancelled" -> "denied"
            else -> "approved"
        }
        val nestedKey = when (approvalType) {
            "local-tool-permission", "connector-grant" -> "ask"
            "x-money-challenge" -> "challenge"
            "credential-request" -> "credentialRequest"
            else -> "approval"
        }
        fun transform(existing: TranscriptEntry): TranscriptEntry {
            val prevMsg = existing.message ?: JsonObject(emptyMap())
            val prevNested = prevMsg[nestedKey] as? JsonObject ?: JsonObject(emptyMap())
            val updatedNested = buildJsonObject {
                prevNested.forEach { (k, v) -> put(k, v) }
                put("status", nextStatus)
                put("decision", decision)
            }
            val updatedMsg = buildJsonObject {
                prevMsg.forEach { (k, v) -> put(k, v) }
                put(nestedKey, updatedNested)
            }
            return existing.copy(
                message = updatedMsg,
                status = nextStatus,
                resolved = true,
                credentialResolution = if (approvalType == "credential-request") {
                    buildJsonObject {
                        put("status", nextStatus)
                        put("decision", decision)
                    }
                } else {
                    existing.credentialResolution
                }
            )
        }

        val updatedEntries: List<TranscriptEntry>
        synchronized(pendingEntriesLock) {
            if (activeAgentId == agentId) {
                val existing = pendingTranscriptMap[entryId]
                if (existing != null) {
                    pendingTranscriptMap[entryId] = transform(existing)
                    recordEntryRevisionLocked(agentId, entryId)
                }
                updatedEntries = sortTranscriptEntries(pendingTranscriptMap.values)
            } else {
                val cached = agentTranscriptCache[agentId].orEmpty()
                updatedEntries = cached.map { if (it.id == entryId) transform(it) else it }
            }
        }
        if (updatedEntries.isNotEmpty()) {
            cacheTranscriptTail(agentId, updatedEntries.filterNot { it.id.startsWith("local-") }.takeLast(80))
            if (activeAgentId == agentId) {
                flushTranscriptState(agentId)
            }
            val tail = updatedEntries.filterNot { it.id.startsWith("local-") }.takeLast(80)
            scope.launch { runCatching { persistTranscriptTail(agentId, tail) } }
        }
        val nextPending = TranscriptNormalizer.computePendingAction(updatedEntries)
        _homeState.update { st ->
            st.copy(
                agents = st.agents.map { ag ->
                    if (ag.id == agentId) {
                        ag.copy(
                            pendingAction = nextPending,
                            awaitingUserResponse = if (nextPending == null) null else ag.awaitingUserResponse
                        )
                    } else ag
                }
            )
        }
        scheduleHomeSnapshotSave()
    }

    suspend fun updateHostSettingsPatch(patch: JsonObject): HostSettings {
        val updated = reconcileHostSettingsNotifications(api.setHostSettings(patch), localNotificationOverride(currentHostId))
        settingsMutationEpoch.incrementAndGet()
        _homeState.update { it.copy(hostSettings = updated) }
        scheduleHomeSnapshotSave()
        return updated
    }

    private fun lastNotificationReadAtKey(hostId: String): String = "last_notification_read_at_$hostId"

    private fun getLastNotificationReadAt(hostId: String): Long {
        return runCatching { Storage.getLongPref(context, lastNotificationReadAtKey(hostId), 0L) }.getOrDefault(0L)
    }

    fun markAllNotificationsRead() {
        val now = System.currentTimeMillis()
        runCatching { Storage.setLongPref(context, lastNotificationReadAtKey(currentHostId), now) }
        _homeState.update { it.copy(unreadNotificationCount = 0) }
    }

    // ---- Chat Session, Prewarm, Persisted Scroll/Unread & Paging ----

    fun getPersistedChatPosition(agentId: String): PersistedChatPosition {
        return ChatReadStateStore.get(context, currentHostId, agentId)
    }

    fun savePersistedChatPosition(
        agentId: String,
        lastReadEntryId: String? = null,
        unreadCount: Int? = null,
        scrollItemIndex: Int? = null,
        scrollItemOffset: Int? = null
    ) {
        if (agentId.isBlank()) return
        ChatReadStateStore.update(context, currentHostId, agentId) { prev ->
            prev.copy(
                lastReadEntryId = lastReadEntryId ?: prev.lastReadEntryId,
                unreadCount = unreadCount ?: prev.unreadCount,
                scrollItemIndex = scrollItemIndex ?: prev.scrollItemIndex,
                scrollItemOffset = scrollItemOffset ?: prev.scrollItemOffset
            )
        }
    }

    private fun cacheTranscriptTail(
        agentId: String,
        tail: List<TranscriptEntry>,
        threadCounts: Map<String, Int> = agentThreadCountsCache[agentId].orEmpty(),
        normalized: List<NormalizedChatItem>? = null,
        skipNormalize: Boolean = false
    ) {
        agentTranscriptCache[agentId] = tail
        if (normalized != null) {
            agentNormalizedCache[agentId] = normalized
        } else if (!skipNormalize) {
            agentNormalizedCache[agentId] = TranscriptNormalizer.normalizeTranscript(tail, threadCounts = threadCounts)
        }
    }

    private fun scheduleTailPersist(agentId: String, tail: List<TranscriptEntry>) {
        tailPersistJob?.cancel()
        tailPersistJob = scope.launch(Dispatchers.IO) {
            delay(500L)
            runCatching { persistTranscriptTail(agentId, tail) }
        }
    }

    private fun scheduleBackgroundTailPersist(agentId: String, tail: List<TranscriptEntry>) {
        backgroundTailPersistJobs.remove(agentId)?.cancel()
        val job = scope.launch(Dispatchers.IO) {
            delay(600L)
            runCatching { persistTranscriptTail(agentId, tail) }
        }
        backgroundTailPersistJobs[agentId] = job
    }

    /**
     * Read-only transcript tail fetch that preserves server unread state.
     * Uses getAgentTranscriptWindow with fallback to getAgentTranscriptTail on legacy hosts;
     * never calls openAgentWindowed.
     */
    private suspend fun fetchReadOnlyTranscriptWindow(
        agentId: String,
        limit: Int
    ): TranscriptWindowResponse? {
        return if (isTranscriptMethodKnownUnsupported(currentHostId, "getAgentTranscriptWindow")) {
            runCatching { api.getAgentTranscriptTail(agentId, limit = limit) }.getOrNull()
        } else {
            runCatching { api.getAgentTranscriptWindow(agentId, limit = limit) }
                .onFailure { err ->
                    if (isUnsupportedTranscriptRpc(err)) {
                        markTranscriptMethodUnsupported(currentHostId, "getAgentTranscriptWindow")
                    }
                }
                .getOrNull()
                ?: if (isTranscriptMethodKnownUnsupported(currentHostId, "getAgentTranscriptWindow")) {
                    runCatching { api.getAgentTranscriptTail(agentId, limit = limit) }.getOrNull()
                } else null
        }
    }

    private fun mergeWindowIntoTranscriptCaches(
        agentId: String,
        window: TranscriptWindowResponse
    ): List<TranscriptEntry> {
        var merged = agentTranscriptCache[agentId].orEmpty()
        for (e in window.entries) {
            merged = upsertCachedTranscriptEntry(merged, e, maxEntries = 80)
        }
        if (merged.isEmpty()) return emptyList()
        val counts = agentThreadCountsCache[agentId].orEmpty() + window.threadCounts
        agentThreadCountsCache[agentId] = counts
        val normalized = TranscriptNormalizer.normalizeTranscript(merged, threadCounts = counts)
        agentTranscriptCache[agentId] = merged
        agentNormalizedCache[agentId] = normalized
        return merged
    }

    /**
     * Read-only background tail prefetch for stale non-active bots.
     * Strictly uses getAgentTranscriptWindow (never openAgentWindowed) so server unread state is preserved.
     */
    private fun prefetchAgentTailReadOnlyIfStale(
        agent: AgentSummary,
        ignoreStaleCheck: Boolean = false
    ) {
        val agentId = agent.id
        if (agentId.isBlank() || agentId == activeAgentId || !Storage.isPaired(context)) return
        if (openChatInitialInFlightAgentId != null) return
        val existing = agentTranscriptCache[agentId].orEmpty()
        if (!ignoreStaleCheck && !isActiveChatTranscriptStale(agent, existing)) return
        val now = System.currentTimeMillis()
        val prevAt = tailPrefetchTimestamps[agentId] ?: 0L
        if (!ignoreStaleCheck && now - prevAt < 4_000L) return
        if (!tailPrefetchInFlight.add(agentId)) return
        tailPrefetchTimestamps[agentId] = now
        val expectedEpoch = sessionEpoch.get()
        scope.launch(Dispatchers.IO) {
            try {
                tailPrefetchSemaphore.withPermit {
                    if (expectedEpoch != sessionEpoch.get() || activeAgentId == agentId || !Storage.isPaired(context)) {
                        return@withPermit
                    }
                    val window = fetchReadOnlyTranscriptWindow(agentId, limit = 30) ?: return@withPermit
                    if (window.entries.isEmpty() || expectedEpoch != sessionEpoch.get()) return@withPermit
                    val merged = mergeWindowIntoTranscriptCaches(agentId, window)
                    if (merged.isEmpty()) return@withPermit
                    pendingPushRefreshAgents.remove(agentId)
                    if (activeAgentId == agentId) {
                        val currentEntries = _chatState.value.entries
                        if (isActiveChatTranscriptStale(agent, currentEntries)) {
                            scope.launch { refreshActiveChat(agentId) }
                        }
                    } else {
                        runCatching { persistTranscriptTail(agentId, merged) }
                    }
                }
            } finally {
                tailPrefetchInFlight.remove(agentId)
            }
        }
    }

    private fun scheduleOpenChatRetry(agentId: String, delayMs: Long = 750L) {
        openChatRetryJob?.cancel()
        val expectedEpoch = sessionEpoch.get()
        openChatRetryJob = scope.launch(Dispatchers.IO) {
            delay(delayMs)
            if (expectedEpoch != sessionEpoch.get() || activeAgentId != agentId || !Storage.isPaired(context)) return@launch
            if (!_chatState.value.hasLoadedServerWindow || _chatState.value.agentId != agentId) {
                refreshActiveChat(agentId, force = false)
            }
        }
    }

    /**
     * Touch-down prewarm helper called when user presses down on a Home bot row.
     * Hydrates in-memory transcript + normalized caches from Room on IO immediately and
     * prefetches tail entries + suggestions via read-only RPCs (never openAgentWindowed)
     * with a 15-second per-agent cooldown so server unread state is preserved.
     */
    fun prewarmChat(agentId: String) {
        if (agentId.isBlank() || !Storage.isPaired(context)) return
        val now = System.currentTimeMillis()
        val prevAt = prewarmTimestamps[agentId] ?: 0L
        if (now - prevAt < 15_000L) return
        prewarmTimestamps[agentId] = now
        val hostId = currentHostId
        scope.launch(Dispatchers.IO) {
            // Warm in-memory ChatReadStateStore off the Main thread
            ChatReadStateStore.get(context, hostId, agentId)
            val existingTail = agentTranscriptCache[agentId]
            if (existingTail.isNullOrEmpty()) {
                val cached = readCachedTranscriptSafe(HostKeyHelper.scopedKey(hostId, agentId))
                if (!cached.isNullOrEmpty() && agentTranscriptCache[agentId].isNullOrEmpty()) {
                    cacheTranscriptTail(agentId, cached)
                }
            } else if (agentNormalizedCache[agentId] == null) {
                agentNormalizedCache[agentId] = TranscriptNormalizer.normalizeTranscript(
                    existingTail,
                    threadCounts = agentThreadCountsCache[agentId].orEmpty()
                )
            }
            launch {
                runCatching {
                    val window = fetchReadOnlyTranscriptWindow(agentId, limit = 80) ?: return@runCatching
                    val tail = window.entries.takeLast(80)
                    if (tail.isNotEmpty()) {
                        if (window.threadCounts.isNotEmpty()) {
                            agentThreadCountsCache[agentId] = window.threadCounts
                        }
                        cacheTranscriptTail(agentId, tail, window.threadCounts)
                        persistTranscriptTail(agentId, tail)
                    }
                }
            }
            launch {
                val agentIsRunning = _homeState.value.agents.find { it.id == agentId }?.isRunning == true
                if (!agentIsRunning) {
                    prefetchSuggestionsIntoCache(agentId)
                }
            }
        }
    }

    private fun syncMarkReadToHost(agentId: String, force: Boolean = false) {
        if (agentId.isBlank() || !Storage.isPaired(context)) return
        val now = System.currentTimeMillis()
        val prev = lastMarkReadSentAt[agentId] ?: 0L
        if (!force && (now - prev) < 500L) return
        lastMarkReadSentAt[agentId] = now
        scope.launch {
            runCatching { api.markAgentRead(agentId) }
            runCatching { api.markAgentViewed(agentId) }
        }
    }

    /**
     * Synchronously primes chatState from in-memory transcript & pre-normalized caches before
     * navigation/Frame 0 so entering or returning to a chat never flashes a loading spinner
     * or runs normalization/disk I/O on the Main thread.
     */
    fun getCachedTranscriptEntries(agentId: String): List<TranscriptEntry> =
        agentTranscriptCache[agentId].orEmpty()

    internal fun getPeekPreviewBubblesFromMemory(agentId: String, maxMessages: Int = 4): List<PeekPreviewBubble> =
        extractPeekPreviewBubbles(agentTranscriptCache[agentId].orEmpty(), maxMessages)

    internal suspend fun loadPeekPreviewBubbles(agentId: String, maxMessages: Int = 4): List<PeekPreviewBubble> {
        if (agentId.isBlank()) return emptyList()
        val memory = agentTranscriptCache[agentId]
        if (!memory.isNullOrEmpty()) {
            return extractPeekPreviewBubbles(memory, maxMessages)
        }
        val hostId = currentHostId
        return withContext(Dispatchers.IO) {
            val cached = readCachedTranscriptSafe(HostKeyHelper.scopedKey(hostId, agentId)).orEmpty()
            if (cached.isNotEmpty() && agentTranscriptCache[agentId].isNullOrEmpty()) {
                cacheTranscriptTail(agentId, cached)
            }
            extractPeekPreviewBubbles(cached, maxMessages)
        }
    }

    fun getCachedAgentExchange(agentId: String, peerAgentId: String): List<AgentExchangeMessage> =
        agentExchangeCache["$agentId::$peerAgentId"].orEmpty()

    fun putCachedAgentExchange(agentId: String, peerAgentId: String, messages: List<AgentExchangeMessage>) {
        if (agentId.isBlank() || peerAgentId.isBlank()) return
        if (messages.isEmpty()) return
        agentExchangeCache["$agentId::$peerAgentId"] = messages
    }

    fun getCachedBotDetail(agentId: String): BotDetailCacheEntry? = botDetailCache[agentId]

    fun putCachedBotDetail(agentId: String, entry: BotDetailCacheEntry) {
        if (agentId.isBlank()) return
        botDetailCache[agentId] = entry
    }

    fun getCachedNotifFrequency(): String = cachedNotificationFrequency

    fun setCachedNotifFrequency(freq: String) {
        if (freq.isNotBlank()) cachedNotificationFrequency = freq
    }

    fun syncNotificationSettingsFromHost(resp: NotificationSettingsResponse) {
        setCachedNotifFrequency(resp.frequency)
        var changed = false
        resp.playSound?.let { remotePlay ->
            if (_homeState.value.playNotificationSound != remotePlay) {
                Storage.setStringPref(context, "play_notification_sound", if (remotePlay) "1" else "0")
                _homeState.update { it.copy(playNotificationSound = remotePlay) }
                changed = true
            }
        }
        val remoteSound = resp.sound?.trim()
        if (!remoteSound.isNullOrEmpty() && !remoteSound.equals("none", ignoreCase = true)) {
            val localSound = _homeState.value.selectedSoundResName
            if (localSound != NotificationService.SOUND_KEY_CUSTOM) {
                val normalized = NotificationService.normalizeSoundKey(remoteSound)
                if (normalized != NotificationService.SOUND_KEY_CUSTOM && normalized != localSound) {
                    Storage.setStringPref(context, "notification_sound_key", normalized)
                    _homeState.update { it.copy(selectedSoundResName = normalized) }
                    changed = true
                }
            }
        }
        if (changed) {
            runCatching { NotificationService.createChannels(context) }
        }
    }

    fun primeChatFromMemoryCache(agentId: String) {
        if (agentId.isBlank()) return
        val current = _chatState.value
        if (current.agentId == agentId && current.entries.isNotEmpty()) return
        val cached = agentTranscriptCache[agentId] ?: return
        val cachedThreadCounts = agentThreadCountsCache[agentId].orEmpty()
        val cachedNormalized = agentNormalizedCache[agentId]
            ?: TranscriptNormalizer.normalizeTranscript(cached, threadCounts = cachedThreadCounts).also {
                agentNormalizedCache[agentId] = it
            }
        val agent = _homeState.value.agents.find { it.id == agentId }
        val lastViewedAt = agent?.lastViewedAt ?: 0L
        val persistedPos = getPersistedChatPosition(agentId)
        val agentActuallyUnread = agent != null && (
            agent.hasUnread ||
                agent.unreadCount > 0 ||
                (lastViewedAt > 0L && (agent.lastMessageAt ?: 0L) > lastViewedAt && agent.lastMessageAuthorId != "user")
            )
        val isExplicitUnread = agentId in explicitlyUnreadAgents
        val latestUserTs = cached.lastOrNull { it.role == "user" || it.kind == "user-attachment" }?.effectiveTimestampMs ?: 0L
        val effectiveLastViewedAt = if (agentActuallyUnread) {
            if (isExplicitUnread) lastViewedAt else maxOf(lastViewedAt, latestUserTs)
        } else 0L
        val initialUnreadAnchor = if (agentActuallyUnread) {
            resolveUnreadAnchorFromLastRead(
                entries = cached,
                lastReadEntryId = persistedPos.lastReadEntryId,
                lastViewedAtMs = effectiveLastViewedAt,
                isExplicitUnread = isExplicitUnread
            )
        } else {
            null
        }
        inMemoryDismissedKeys.remove(agentId)
        val preservedSuggestions = lookupPreservedSuggestions(agentId, cached.lastOrNull()?.id.orEmpty())
        _chatState.value = ChatSessionState(
            agentId = agentId,
            entries = cached,
            normalizedItems = cachedNormalized,
            threadCounts = cachedThreadCounts,
            isLoadingInitial = false,
            hasLoadedServerWindow = false,
            initialLastViewedAt = effectiveLastViewedAt,
            windowReachesBoundary = TranscriptNormalizer.windowReachesBoundary(cached, null, effectiveLastViewedAt),
            unreadAnchorEntryId = initialUnreadAnchor,
            suggestions = preservedSuggestions,
            suggestionsDismissed = false
        )
    }

    suspend fun openChat(agentId: String) {
        val previousActiveAgentId = activeAgentId
        activeAgentId = agentId
        val wasExplicitUnread = explicitlyUnreadAgents.remove(agentId)
        streamFlushPacer.reset()
        deferredOpenHomeReadSyncJob?.cancel()
        val agent = _homeState.value.agents.find { it.id == agentId }
        val lastViewedAt = agent?.lastViewedAt ?: 0L
        val eagerWatermark = maxOf(System.currentTimeMillis(), agent?.lastMessageAt ?: 0L)
        localReadWatermarks[agentId] = maxOf(eagerWatermark, localReadWatermarks[agentId] ?: 0L)

        withContext(Dispatchers.IO) {
            val persistedPos = getPersistedChatPosition(agentId)
            val agentActuallyUnread = agent != null && (
                agent.hasUnread ||
                    agent.unreadCount > 0 ||
                    (lastViewedAt > 0L && (agent.lastMessageAt ?: 0L) > lastViewedAt && agent.lastMessageAuthorId != "user")
                )
            val isExplicitUnreadOnOpen = wasExplicitUnread
            val effectiveLastViewedAt = if (agentActuallyUnread) lastViewedAt else 0L

            // Defer exiting HomeScreen read-clear & SharedPreferences writes until after the 320ms
            // NavHost slide-in transition finishes so HomeScreen never recomposes mid-animation.
            deferredOpenHomeReadSyncJob = scope.launch(Dispatchers.IO) {
                delay(360L)
                if (activeAgentId != agentId) return@launch
                markAllNotificationsRead()
                savePersistedChatPosition(
                    agentId = agentId,
                    unreadCount = 0,
                    scrollItemIndex = if (agentActuallyUnread) persistedPos.scrollItemIndex else 0,
                    scrollItemOffset = if (agentActuallyUnread) persistedPos.scrollItemOffset else 0
                )
                _homeState.update { st ->
                    st.copy(
                        agents = st.agents.map {
                            if (it.id == agentId) {
                                it.copy(
                                    hasUnread = false,
                                    unreadCount = 0,
                                    lastViewedAt = maxOf(it.lastViewedAt, eagerWatermark)
                                )
                            } else it
                        }
                    )
                }
                scheduleHomeSnapshotSave()
                syncMarkReadToHost(agentId, force = true)
            }

            val cacheKey = HostKeyHelper.scopedKey(currentHostId, agentId)
            val cached = agentTranscriptCache[agentId]
                ?: readCachedTranscriptSafe(cacheKey)
                ?: emptyList()

            val mergedCacheWithOutbox = mergeOutboxEntries(agentId, cached)
            val withOutbox = synchronized(pendingEntriesLock) {
                stashActiveOptimisticLocked(previousActiveAgentId)
                val combined = includePendingOptimisticLocked(agentId, mergedCacheWithOutbox)
                pendingTranscriptMap.clear()
                combined.forEach { pendingTranscriptMap[it.id] = it }
                latestAppliedChatStateRevision = 0L
                pendingTranscriptDirty = false
                combined
            }

            val cachedLatestUserTs = withOutbox.lastOrNull { it.role == "user" || it.kind == "user-attachment" }?.effectiveTimestampMs ?: 0L
            val initialEffectiveLastViewedAt = if (agentActuallyUnread) {
                if (isExplicitUnreadOnOpen) effectiveLastViewedAt else maxOf(effectiveLastViewedAt, cachedLatestUserTs)
            } else 0L
            val initialUnreadAnchor = if (agentActuallyUnread) {
                resolveUnreadAnchorFromLastRead(
                    entries = withOutbox,
                    lastReadEntryId = persistedPos.lastReadEntryId,
                    lastViewedAtMs = initialEffectiveLastViewedAt,
                    isExplicitUnread = isExplicitUnreadOnOpen
                )
            } else {
                null
            }

            val cachedThreadCounts = agentThreadCountsCache[agentId].orEmpty()
            val existingChat = _chatState.value
            val sameEntriesAlreadyShown = existingChat.agentId == agentId &&
                existingChat.entries == withOutbox &&
                existingChat.threadCounts == cachedThreadCounts
            if (!sameEntriesAlreadyShown) {
                val normalized = if (withOutbox == cached) {
                    agentNormalizedCache[agentId]
                        ?: TranscriptNormalizer.normalizeTranscript(withOutbox, threadCounts = cachedThreadCounts).also {
                            agentNormalizedCache[agentId] = it
                        }
                } else {
                    TranscriptNormalizer.normalizeTranscript(withOutbox, threadCounts = cachedThreadCounts)
                }
                inMemoryDismissedKeys.remove(agentId)
                val preservedSuggestions = lookupPreservedSuggestions(agentId, withOutbox.lastOrNull()?.id.orEmpty())
                val preserveLoading = existingChat.agentId == agentId && existingChat.isSuggestionsLoading
                _chatState.value = ChatSessionState(
                    agentId = agentId,
                    entries = withOutbox,
                    normalizedItems = normalized,
                    threadCounts = cachedThreadCounts,
                    isLoadingInitial = withOutbox.isEmpty(),
                    hasLoadedServerWindow = false,
                    initialLastViewedAt = initialEffectiveLastViewedAt,
                    windowReachesBoundary = TranscriptNormalizer.windowReachesBoundary(withOutbox, null, initialEffectiveLastViewedAt),
                    unreadAnchorEntryId = initialUnreadAnchor,
                    suggestions = preservedSuggestions,
                    isSuggestionsLoading = preserveLoading,
                    suggestionsDismissed = false
                )
                if (normalized.isNotEmpty()) {
                    prewarmActiveChatRenderCaches(agentId, normalized)
                }
            } else if (existingChat.isLoadingInitial || existingChat.unreadAnchorEntryId != initialUnreadAnchor) {
                _chatState.update {
                    it.copy(
                        isLoadingInitial = false,
                        unreadAnchorEntryId = initialUnreadAnchor
                    )
                }
            }

        openChatRetryJob?.cancel()
        openChatInitialInFlightAgentId = agentId
        // When memory cache already primed Frame 0 for an already-read & non-stale chat, yield briefly so slide-in frames stay unobstructed.
        val isCachedStale = agent != null && isActiveChatTranscriptStale(agent, withOutbox)
        if (sameEntriesAlreadyShown && withOutbox.isNotEmpty() && !agentActuallyUnread && !isCachedStale) {
            delay(120L)
            if (activeAgentId != agentId) {
                if (openChatInitialInFlightAgentId == agentId) openChatInitialInFlightAgentId = null
                return@withContext
            }
        }

        val fetchStartRevision = transcriptRevision.get()
        try {
            val expectsHistory = agent != null && (
                !agent.lastMessagePreview.isNullOrBlank() ||
                    !agent.lastMessageId.isNullOrBlank() ||
                    !agent.newestEntryId.isNullOrBlank() ||
                    agent.lastEntry != null
                )
            var lastPrimaryErr: Throwable? = null
            var primaryUnsupported = isTranscriptMethodKnownUnsupported(currentHostId, "openAgentWindowed")
            var window = if (primaryUnsupported) {
                null
            } else {
                runCatching { api.openAgentWindowed(agentId, limit = 80) }
                    .onFailure { err ->
                        lastPrimaryErr = err
                        if (isUnsupportedTranscriptRpc(err)) {
                            primaryUnsupported = true
                            markTranscriptMethodUnsupported(currentHostId, "openAgentWindowed")
                        }
                        android.util.Log.w("ChatRepository", "openAgentWindowed failed for $agentId: ${err.message}")
                    }
                    .getOrNull()
            }
            if (shouldFallbackTranscriptRpc(lastPrimaryErr, window, expectsHistory, primaryUnsupported)) {
                val fallbackCalls = listOf<Pair<String, suspend () -> TranscriptWindowResponse>>(
                    "getAgentTranscriptWindow" to { api.getAgentTranscriptWindow(agentId, limit = 80) },
                    "getAgentTranscriptTail" to { api.getAgentTranscriptTail(agentId, limit = 80) },
                    "getAgentTranscript" to { api.getAgentTranscript(agentId) }
                )
                for ((label, call) in fallbackCalls) {
                    if (label != "getAgentTranscript" && isTranscriptMethodKnownUnsupported(currentHostId, label)) {
                        continue
                    }
                    var callErr: Throwable? = null
                    var callUnsupported = false
                    val alt = runCatching { call() }
                        .onFailure { err ->
                            callErr = err
                            if (label != "getAgentTranscript" && isUnsupportedTranscriptRpc(err)) {
                                callUnsupported = true
                                markTranscriptMethodUnsupported(currentHostId, label)
                            }
                            android.util.Log.w("ChatRepository", "$label failed for $agentId: ${err.message}")
                        }
                        .getOrNull()
                    if (alt != null && (window == null || alt.entries.isNotEmpty())) {
                        window = alt
                        if (alt.entries.isNotEmpty()) break
                    } else if (callErr != null && !callUnsupported) {
                        // Do not cascade across remaining RPCs on a pure transport/timeout failure.
                        lastPrimaryErr = callErr
                        break
                    }
                }
            }
            if (window == null && lastPrimaryErr != null) {
                if (activeAgentId == agentId) {
                    _chatState.update { it.copy(isLoadingInitial = false, hasLoadedServerWindow = false) }
                    scheduleOpenChatRetry(agentId, 750L)
                }
                return@withContext
            }
            val resolvedWindow = window ?: TranscriptWindowResponse()
            var windowEntries = resolvedWindow.entries
            var nextBeforeSeq = resolvedWindow.nextBeforeSeq
            var threadCounts = resolvedWindow.threadCounts

            // Auto-backfill if the newest tail window only contains hidden tool/telemetry entries
            var backfillAttempts = 0
            while (nextBeforeSeq != null && backfillAttempts < 3) {
                val visibleCount = TranscriptNormalizer.normalizeTranscript(windowEntries, threadCounts = threadCounts)
                    .count { it !is NormalizedChatItem.ToolGroup || TranscriptNormalizer.extractCuaScreenshots(it).isNotEmpty() }
                if (visibleCount > 0) break
                val older = if (isTranscriptMethodKnownUnsupported(currentHostId, "getAgentTranscriptWindow")) {
                    runCatching { api.getAgentTranscriptTail(agentId, beforeSeq = nextBeforeSeq, limit = 80) }.getOrNull()
                } else {
                    runCatching { api.getAgentTranscriptWindow(agentId, beforeSeq = nextBeforeSeq, limit = 80) }
                        .onFailure { err ->
                            if (isUnsupportedTranscriptRpc(err)) {
                                markTranscriptMethodUnsupported(currentHostId, "getAgentTranscriptWindow")
                            }
                        }
                        .getOrElse { runCatching { api.getAgentTranscriptTail(agentId, beforeSeq = nextBeforeSeq, limit = 80) }.getOrNull() }
                } ?: break
                if (older.entries.isEmpty()) break
                val seenIds = windowEntries.map { it.id }.toHashSet()
                windowEntries = older.entries.filter { it.id !in seenIds } + windowEntries
                nextBeforeSeq = older.nextBeforeSeq
                if (older.threadCounts.isNotEmpty()) {
                    threadCounts = threadCounts + older.threadCounts
                }
                backfillAttempts++
            }

            if (activeAgentId != agentId) return@withContext
            val outboxRows = runCatching { db.outboxDao().getOutboxForAgent(currentHostId, agentId) }.getOrDefault(emptyList())
            val initialLocalStatus = computeOptimisticLocalStatus(_homeState.value.isOffline, eventStream.connectionState.value)
            val applyRev: Long
            val merged: List<TranscriptEntry>
            val mergedNextBeforeSeq: Long?
            val matchedOutboxToDelete: List<String>
            synchronized(pendingEntriesLock) {
                val existingSnapshot = includePendingOptimisticLocked(agentId, pendingTranscriptMap.values.toList())
                val entryRevs = entryRevisionsByAgent[agentId]?.toMap().orEmpty()
                val removedRevs = removedRevisionsByAgent[agentId]?.toMap().orEmpty()
                val existingCursorAuthoritative = _chatState.value.agentId == agentId &&
                    _chatState.value.hasLoadedServerWindow &&
                    _chatState.value.nextBeforeSeq == null
                val (mergedWindow, resolvedNextBefore) = mergeRefreshedTranscriptWindow(
                    existingEntries = existingSnapshot,
                    freshWindowEntries = windowEntries,
                    existingNextBeforeSeq = if (_chatState.value.agentId == agentId) _chatState.value.nextBeforeSeq else null,
                    freshNextBeforeSeq = nextBeforeSeq,
                    fetchStartRevision = fetchStartRevision,
                    entryRevisions = entryRevs,
                    removedRevisions = removedRevs,
                    inFlightNonces = inFlightSendNonces.toSet(),
                    existingCursorAuthoritative = existingCursorAuthoritative
                )
                val (withOutbox, resolvedIdsToDelete) = mergeOutboxItemsInMemory(mergedWindow, outboxRows, initialLocalStatus)
                matchedOutboxToDelete = resolvedIdsToDelete
                val finalMerged = includePendingOptimisticLocked(agentId, withOutbox)
                prunePendingOptimisticLocked(agentId, finalMerged)
                merged = finalMerged
                mergedNextBeforeSeq = resolvedNextBefore
                pendingTranscriptMap.clear()
                merged.forEach { pendingTranscriptMap[it.id] = it }
                applyRev = transcriptRevision.incrementAndGet()
                pendingTranscriptDirty = false
            }
            if (matchedOutboxToDelete.isNotEmpty()) {
                scope.launch(Dispatchers.IO) {
                    matchedOutboxToDelete.forEach { runCatching { db.outboxDao().deleteItem(it) } }
                }
            }
            val tail = merged.filterNot { it.id.startsWith("local-") }.takeLast(80)
            val normalizedMerged = TranscriptNormalizer.normalizeTranscript(merged, threadCounts = threadCounts)
            agentThreadCountsCache[agentId] = threadCounts
            val normalizedTail = if (merged == tail) normalizedMerged else null
            cacheTranscriptTail(agentId, tail, threadCounts, normalizedTail)
            val isExplicitUnreadNow = agentId in explicitlyUnreadAgents
            val mergedLatestUserTs = merged.lastOrNull { it.role == "user" || it.kind == "user-attachment" }?.effectiveTimestampMs ?: 0L
            val resolvedInitialLastViewedAt = if (agentActuallyUnread) {
                if (isExplicitUnreadNow) effectiveLastViewedAt else maxOf(effectiveLastViewedAt, mergedLatestUserTs)
            } else 0L
            val reachesBoundary = TranscriptNormalizer.windowReachesBoundary(merged, mergedNextBeforeSeq, resolvedInitialLastViewedAt)
            val resolvedAnchor = if (agentActuallyUnread) {
                val existingExplicitAnchor = if (isExplicitUnreadNow) {
                    _chatState.value.unreadAnchorEntryId?.takeIf { id -> merged.any { it.id == id } }
                } else null
                existingExplicitAnchor ?: resolveUnreadAnchorFromLastRead(
                    entries = merged,
                    lastReadEntryId = persistedPos.lastReadEntryId,
                    lastViewedAtMs = resolvedInitialLastViewedAt,
                    isExplicitUnread = isExplicitUnreadNow
                )
            } else {
                null
            }
            val shouldApplyState = synchronized(pendingEntriesLock) {
                if (activeAgentId != agentId || applyRev < latestAppliedChatStateRevision) {
                    false
                } else {
                    latestAppliedChatStateRevision = applyRev
                    true
                }
            }
            if (shouldApplyState) {
                _chatState.update { cur ->
                    val unchanged = cur.agentId == agentId &&
                        cur.entries == merged &&
                        cur.threadCounts == threadCounts &&
                        cur.unreadAnchorEntryId == resolvedAnchor &&
                        cur.initialLastViewedAt == resolvedInitialLastViewedAt
                    if (unchanged) {
                        cur.copy(
                            nextBeforeSeq = mergedNextBeforeSeq,
                            windowReachesBoundary = reachesBoundary,
                            isLoadingInitial = false,
                            hasLoadedServerWindow = true
                        )
                    } else {
                        cur.copy(
                            entries = merged,
                            normalizedItems = normalizedMerged,
                            nextBeforeSeq = mergedNextBeforeSeq,
                            threadCounts = threadCounts,
                            initialLastViewedAt = resolvedInitialLastViewedAt,
                            windowReachesBoundary = reachesBoundary,
                            unreadAnchorEntryId = resolvedAnchor,
                            isLoadingInitial = false,
                            hasLoadedServerWindow = true
                        )
                    }
                }
            }
            val shouldReflush = synchronized(pendingEntriesLock) { pendingTranscriptDirty && activeAgentId == agentId }
            if (shouldReflush) {
                scheduleCoalesceFlush(agentId)
            }
            // Secondary metadata runs AFTER the chat window is already rendered so openAgentWindowed has zero contention.
            if (normalizedMerged.isNotEmpty()) {
                prewarmActiveChatRenderCaches(agentId, normalizedMerged)
            }
            scope.launch(Dispatchers.IO) {
                refreshSuggestionSettingsIfStale()
            }
            scope.launch(Dispatchers.IO) {
                val agentIsRunning = agent?.isRunning == true || agent?.isComposingMessage == true
                if (!agentIsRunning) {
                    prefetchSuggestionsIntoCache(agentId)
                }
            }
            scope.launch(Dispatchers.IO) {
                refreshPluginRuntime(agentId)
            }
            scope.launch(Dispatchers.IO) {
                persistTranscriptTail(agentId, tail)
                val latestServerEntryId = windowEntries.lastOrNull()?.id
                val latestEntryTs = windowEntries.maxOfOrNull { it.effectiveTimestampMs } ?: 0L
                val settledWatermark = maxOf(System.currentTimeMillis(), latestEntryTs, localReadWatermarks[agentId] ?: 0L)
                if (agentId !in explicitlyUnreadAgents) {
                    localReadWatermarks[agentId] = settledWatermark
                    savePersistedChatPosition(
                        agentId = agentId,
                        lastReadEntryId = latestServerEntryId,
                        unreadCount = 0
                    )
                    runCatching { api.markAgentViewed(agentId) }
                    runCatching { api.markAgentRead(agentId) }
                    _homeState.update { st ->
                        st.copy(
                            agents = st.agents.map {
                                if (it.id == agentId) {
                                    it.copy(
                                        hasUnread = false,
                                        unreadCount = 0,
                                        lastViewedAt = maxOf(it.lastViewedAt, settledWatermark)
                                    )
                                } else it
                            }
                        )
                    }
                    scheduleHomeSnapshotSave()
                }
                val agentIsRunning = agent?.isRunning == true || agent?.isComposingMessage == true
                val sugSettings = _homeState.value.suggestionSettings
                if (activeAgentId == agentId && !agentIsRunning && sugSettings.enabled && sugSettings.aiEnabled) {
                    loadSuggestions(agentId, isPrefetch = true)
                }
            }
        } catch (e: Throwable) {
            android.util.Log.w("ChatRepository", "openChat failed for $agentId", e)
            _chatState.update { it.copy(isLoadingInitial = false, hasLoadedServerWindow = false) }
            scheduleOpenChatRetry(agentId, 750L)
        } finally {
            if (openChatInitialInFlightAgentId == agentId) {
                openChatInitialInFlightAgentId = null
            }
        }
        }
    }

    private fun resolveUnreadAnchorFromLastRead(
        entries: List<TranscriptEntry>,
        lastReadEntryId: String?,
        lastViewedAtMs: Long = 0L,
        isExplicitUnread: Boolean = false
    ): String? = Companion.resolveUnreadAnchorFromLastRead(
        entries = entries,
        lastReadEntryId = lastReadEntryId,
        lastViewedAtMs = lastViewedAtMs,
        isExplicitUnread = isExplicitUnread
    )

    fun closeChat(closingAgentId: String? = null) {
        val currentActiveId = activeAgentId
        val isClosingActive = closingAgentId == null || currentActiveId == closingAgentId
        val closingId = closingAgentId ?: currentActiveId
        if (isClosingActive) {
            activeAgentId = null
            prewarmRenderJob?.cancel()
            prewarmRenderJob = null
            deferredOpenHomeReadSyncJob?.cancel()
            agentUpsertedStaleRefreshJob?.cancel()
            agentUpsertedStaleRefreshJob = null
            coalesceFlushJob?.cancel()
            synchronized(pendingEntriesLock) {
                latestAppliedChatStateRevision = 0L
                pendingTranscriptDirty = false
            }
            streamFlushPacer.reset()
            api.cancelInlineCompletion()
        }
        if (!closingId.isNullOrBlank() && closingId !in explicitlyUnreadAgents) {
            val agentLastAt = _homeState.value.agents.find { it.id == closingId }?.lastMessageAt ?: 0L
            val tailTs = _chatState.value.entries.maxOfOrNull { it.effectiveTimestampMs } ?: 0L
            val closingWatermark = maxOf(System.currentTimeMillis(), agentLastAt, tailTs, localReadWatermarks[closingId] ?: 0L)
            localReadWatermarks[closingId] = closingWatermark
            val closingTail = agentTranscriptCache[closingId]
            val closingTailJob = tailPersistJob
            if (isClosingActive) {
                tailPersistJob = null
            }
            scope.launch(Dispatchers.IO) {
                closingTailJob?.cancel()
                savePersistedChatPosition(agentId = closingId, unreadCount = 0)
                if (!closingTail.isNullOrEmpty()) {
                    runCatching { persistTranscriptTail(closingId, closingTail) }
                }
            }
            _homeState.update { st ->
                val target = st.agents.find { it.id == closingId }
                if (target != null && (target.hasUnread || target.unreadCount > 0 || target.lastViewedAt < closingWatermark)) {
                    st.copy(
                        agents = st.agents.map { ag ->
                            if (ag.id == closingId) {
                                ag.copy(
                                    hasUnread = false,
                                    unreadCount = 0,
                                    lastViewedAt = maxOf(ag.lastViewedAt, closingWatermark)
                                )
                            } else ag
                        }
                    )
                } else {
                    st
                }
            }
            scheduleHomeSnapshotSave()
            syncMarkReadToHost(closingId, force = true)
        }
    }

    private fun resolveEffectiveIsDark(): Boolean {
        return when (_homeState.value.appearance.lowercase(java.util.Locale.US)) {
            "dark" -> true
            "light" -> false
            else -> {
                val mask = context.resources.configuration.uiMode and android.content.res.Configuration.UI_MODE_NIGHT_MASK
                mask == android.content.res.Configuration.UI_MODE_NIGHT_YES
            }
        }
    }

    private fun resolveEffectiveIsZh(): Boolean {
        val lang = _homeState.value.language.lowercase(java.util.Locale.US)
        if (lang.startsWith("zh")) return true
        if (lang.startsWith("en")) return false
        return java.util.Locale.getDefault().language.startsWith("zh")
    }

    private fun prewarmActiveChatRenderCaches(
        agentId: String,
        items: List<NormalizedChatItem>,
        targetSlice: List<NormalizedChatItem>? = null
    ) {
        prewarmRenderJob?.cancel()
        val isDarkTheme = resolveEffectiveIsDark()
        val isZh = resolveEffectiveIsZh()
        val agentsSnapshot = _homeState.value.agents
        val botColorInChat = _homeState.value.botColorInChat
        val pluginRuntimeSnapshot = _homeState.value.pluginRuntime
        val hostKey = api.currentHostStorageKey()
        val activeAgent = agentsSnapshot.find { it.id == agentId }
        val userTintTextColor = if (botColorInChat && activeAgent != null && !activeAgent.isGroup) {
            dev.rokbot.app.ui.components.BotHues.forAgent(activeAgent, isDarkTheme).onSolid
        } else {
            null
        }
        prewarmRenderJob = scope.launch(Dispatchers.Default) {
            val mentionLookup = dev.rokbot.app.ui.chat.AgentMentionLookup.fromAgents(agentsSnapshot)
            val pluginRules = dev.rokbot.app.ui.chat.buildActivePluginDeepLinkRules(pluginRuntimeSnapshot)
            val slice = targetSlice ?: items.asReversed().take(60)
            for (item in slice) {
                ensureActive()
                if (activeAgentId != agentId) return@launch
                if (item is NormalizedChatItem.MessageBubble && item.content.isNotBlank()) {
                    val sanitized = if (item.isUser) {
                        item.content
                    } else {
                        TranscriptNormalizer.stripThinkingTags(item.content)
                    }
                    val lifted = if (!item.isStreaming) {
                        dev.rokbot.app.ui.chat.applyLinkLift(sanitized, isStreaming = false).displayContent
                    } else {
                        sanitized
                    }
                    if (lifted.isNotBlank()) {
                        dev.rokbot.app.ui.chat.prewarmRichInlineParagraphs(
                            rawMarkdown = lifted,
                            isDark = isDarkTheme,
                            isZh = isZh,
                            isUserBubble = item.isUser,
                            mentionLookup = mentionLookup,
                            activePluginDeepLinks = pluginRules,
                            userTextColorOverride = if (item.isUser) userTintTextColor else null
                        )
                    }
                }
            }
            ensureActive()
            if (activeAgentId != agentId) return@launch
            dev.rokbot.app.ui.chat.prewarmAttachmentImages(
                context = context,
                agentId = agentId,
                hostKey = hostKey,
                items = if (targetSlice != null) slice.asReversed() else items,
                maxImages = 24,
                targetPx = 540
            )
        }
    }

    fun clearOlderLoadError() {
        _chatState.update { cur ->
            if (cur.olderLoadError == null) cur else cur.copy(olderLoadError = null)
        }
    }

    suspend fun loadOlderMessages(): Boolean {
        val current = _chatState.value
        val targetAgentId = current.agentId
        var cursorBeforeSeq = current.nextBeforeSeq ?: return false
        if (current.isLoadingOlder || targetAgentId.isBlank()) return false

        _chatState.update {
            if (it.agentId != targetAgentId) it
            else it.copy(isLoadingOlder = true, olderLoadError = null)
        }
        return try {
            withContext(Dispatchers.IO) {
                val accumulatedOlder = ArrayList<TranscriptEntry>()
                var accumulatedCounts = emptyMap<String, Int>()
                var finalNextBeforeSeq: Long? = cursorBeforeSeq
                val existingIds = synchronized(pendingEntriesLock) {
                    if (activeAgentId != targetAgentId) return@withContext false
                    pendingTranscriptMap.keys.toHashSet()
                }
                val maxEmptyPageHops = 5
                var hops = 0
                while (hops < maxEmptyPageHops) {
                    hops++
                    val res = fetchOlderTranscriptPage(targetAgentId, cursorBeforeSeq, limit = 80)
                    if (activeAgentId != targetAgentId) return@withContext false

                    val candidateNext = res.nextBeforeSeq?.takeIf { it < cursorBeforeSeq }
                    finalNextBeforeSeq = candidateNext
                    if (res.entries.isNotEmpty()) {
                        accumulatedOlder.addAll(res.entries)
                    }
                    if (res.threadCounts.isNotEmpty()) {
                        accumulatedCounts = accumulatedCounts + res.threadCounts
                    }

                    val freshBatch = res.entries.filter { it.id !in existingIds }
                    res.entries.forEach { existingIds.add(it.id) }
                    val addedVisible = if (freshBatch.isEmpty()) {
                        false
                    } else {
                        TranscriptNormalizer.normalizeTranscript(
                            freshBatch,
                            threadCounts = accumulatedCounts
                        ).any { item ->
                            (item !is NormalizedChatItem.ToolGroup || TranscriptNormalizer.extractCuaScreenshots(item).isNotEmpty()) &&
                                (item !is NormalizedChatItem.MessageBubble || !TranscriptNormalizer.shouldDropHiddenOutboundBubble(item))
                        }
                    }

                    if (addedVisible || candidateNext == null || res.entries.isEmpty()) {
                        break
                    }
                    cursorBeforeSeq = candidateNext
                }

                var newlyPrepended: List<NormalizedChatItem> = emptyList()
                var updatedItems: List<NormalizedChatItem> = emptyList()
                synchronized(pendingEntriesLock) {
                    if (activeAgentId != targetAgentId) return@withContext false
                    val latestState = _chatState.value
                    if (latestState.agentId != targetAgentId) return@withContext false
                    val prevKeys = latestState.normalizedItems.mapTo(HashSet(latestState.normalizedItems.size)) { it.key }
                    val combined = sortTranscriptEntries((accumulatedOlder + pendingTranscriptMap.values).distinctBy { it.id })
                    pendingTranscriptMap.clear()
                    combined.forEach { pendingTranscriptMap[it.id] = it }
                    val applyRev = transcriptRevision.incrementAndGet()
                    latestAppliedChatStateRevision = maxOf(latestAppliedChatStateRevision, applyRev)
                    val list = pendingTranscriptMap.values.toList()
                    val nextCounts = latestState.threadCounts + accumulatedCounts
                    val lastViewed = latestState.initialLastViewedAt
                    val reachesBoundary = TranscriptNormalizer.windowReachesBoundary(list, finalNextBeforeSeq, lastViewed)
                    val rawNormalized = TranscriptNormalizer.normalizeTranscript(list, threadCounts = nextCounts)
                    val normalized = TranscriptNormalizer.reuseUnchangedItems(latestState.normalizedItems, rawNormalized)
                    updatedItems = normalized
                    newlyPrepended = normalized.filter { it.key !in prevKeys }.asReversed()
                    _chatState.update {
                        if (it.agentId != targetAgentId) {
                            it
                        } else {
                            it.copy(
                                entries = list,
                                normalizedItems = normalized,
                                nextBeforeSeq = finalNextBeforeSeq,
                                threadCounts = nextCounts,
                                windowReachesBoundary = reachesBoundary,
                                isLoadingOlder = false,
                                olderLoadError = null
                            )
                        }
                    }
                }
                if (activeAgentId == targetAgentId && newlyPrepended.isNotEmpty()) {
                    prewarmActiveChatRenderCaches(
                        agentId = targetAgentId,
                        items = updatedItems,
                        targetSlice = newlyPrepended
                    )
                }
                true
            }
        } catch (ce: kotlinx.coroutines.CancellationException) {
            _chatState.update {
                if (it.agentId == targetAgentId && it.isLoadingOlder) it.copy(isLoadingOlder = false) else it
            }
            throw ce
        } catch (err: Throwable) {
            android.util.Log.w("ChatRepository", "loadOlderMessages failed for $targetAgentId at beforeSeq=$cursorBeforeSeq: ${err.message}")
            _chatState.update {
                if (it.agentId != targetAgentId) {
                    it
                } else {
                    it.copy(
                        isLoadingOlder = false,
                        olderLoadError = err.message?.takeIf { m -> m.isNotBlank() } ?: "load_older_failed"
                    )
                }
            }
            false
        } finally {
            _chatState.update {
                if (it.agentId == targetAgentId && it.isLoadingOlder) it.copy(isLoadingOlder = false) else it
            }
        }
    }

    private suspend fun fetchOlderTranscriptPage(
        agentId: String,
        beforeSeq: Long,
        limit: Int = 80
    ): TranscriptWindowResponse {
        val windowUnsupported = isTranscriptMethodKnownUnsupported(currentHostId, "getAgentTranscriptWindow")
        if (windowUnsupported) {
            return api.getAgentTranscriptTail(agentId, beforeSeq = beforeSeq, limit = limit)
        }
        return try {
            api.getAgentTranscriptWindow(agentId, beforeSeq = beforeSeq, limit = limit)
        } catch (err: Throwable) {
            if (err is CancellationException) throw err
            if (isUnsupportedTranscriptRpc(err)) {
                markTranscriptMethodUnsupported(currentHostId, "getAgentTranscriptWindow")
                api.getAgentTranscriptTail(agentId, beforeSeq = beforeSeq, limit = limit)
            } else {
                throw err
            }
        }
    }

    private fun buildOutboxAttachments(item: OutboxItemEntity): List<AttachmentRef> {
        val committed = runCatching { json.decodeFromString<List<String>>(item.attachmentPathsJson) }.getOrDefault(emptyList())
        val names = runCatching { json.decodeFromString<List<String>>(item.attachmentNamesJson) }.getOrDefault(emptyList())
        val pending = runCatching { json.decodeFromString<List<PendingUploadItem>>(item.pendingUploadsJson) }.getOrDefault(emptyList())
        val out = mutableListOf<AttachmentRef>()
        committed.forEachIndexed { idx, path ->
            out.add(
                AttachmentRef(
                    path = path,
                    fileName = names.getOrNull(idx) ?: path.substringAfterLast('/')
                )
            )
        }
        pending.forEach { p ->
            if (p.committedPath == null) {
                out.add(
                    AttachmentRef(
                        path = p.localUri,
                        url = p.localUri,
                        fileName = p.name,
                        mimeType = p.mimeType,
                        sizeBytes = p.size,
                        durationMs = p.durationMs,
                        width = p.width,
                        height = p.height
                    )
                )
            }
        }
        return out
    }

    private fun mergeOutboxItemsInMemory(
        hostEntries: List<TranscriptEntry>,
        outbox: List<OutboxItemEntity>,
        initialLocalStatus: String
    ): Pair<List<TranscriptEntry>, List<String>> {
        if (outbox.isEmpty()) return sortTranscriptEntries(hostEntries) to emptyList()
        val hostIds = hostEntries.map { it.id }.toHashSet()
        val extra = mutableListOf<TranscriptEntry>()
        val toDelete = mutableListOf<String>()
        for (item in outbox) {
            val localId = "local-${item.id}"
            val syntheticLocal = TranscriptEntry(
                kind = "message",
                id = localId,
                seq = 0L,
                timestampMs = item.createdAt,
                clientNonce = item.clientNonce,
                role = "user",
                content = item.prompt,
                replyTo = item.replyTo
            )
            if (hostEntries.any { !it.id.startsWith("local-") && shouldReconcileOptimisticEntry(syntheticLocal, it) }) {
                toDelete.add(item.id)
                continue
            }
            if (localId in hostIds) {
                continue
            }
            val atts = buildOutboxAttachments(item).takeIf { it.isNotEmpty() }
            extra.add(
                TranscriptEntry(
                    kind = "message",
                    id = localId,
                    seq = 0L,
                    timestampMs = item.createdAt,
                    clientNonce = item.clientNonce,
                    role = "user",
                    content = item.prompt,
                    replyTo = item.replyTo,
                    attachments = atts,
                    localStatus = when {
                        item.attempts == 0 && !item.permanentFailure -> initialLocalStatus
                        else -> "failed"
                    },
                    localError = item.lastError
                )
            )
        }
        return sortTranscriptEntries(hostEntries + extra) to toDelete
    }

    private suspend fun mergeOutboxEntries(agentId: String, hostEntries: List<TranscriptEntry>): List<TranscriptEntry> {
        val outbox = db.outboxDao().getOutboxForAgent(currentHostId, agentId)
        if (outbox.isEmpty()) return hostEntries
        val initialLocalStatus = computeOptimisticLocalStatus(_homeState.value.isOffline, eventStream.connectionState.value)
        val (merged, toDelete) = mergeOutboxItemsInMemory(hostEntries, outbox, initialLocalStatus)
        for (id in toDelete) {
            db.outboxDao().deleteItem(id)
        }
        return merged
    }

    // ---- Drafts ----

    suspend fun loadDraft(agentId: String): DraftEntity? {
        val key = HostKeyHelper.scopedKey(currentHostId, agentId)
        val local = db.draftDao().getDraft(key)
        val hasLocalContent = local != null && (
            local.text.isNotBlank() ||
                !local.quoteEntryId.isNullOrBlank() ||
                (local.attachmentsJson.isNotBlank() && local.attachmentsJson != "[]")
            )
        if (hasLocalContent) return local

        val remote = runCatching { api.getAgentDraft(agentId) }.getOrNull()
        val remoteText = remote?.resolvedText().orEmpty()
        val remoteReplyTo = remote?.resolvedReplyTo()?.takeIf { it.isNotBlank() }
        if (remoteText.isNotBlank() || remoteReplyTo != null) {
            val hydrated = DraftEntity(
                draftKey = key,
                hostId = currentHostId,
                agentId = agentId,
                text = remoteText,
                quoteEntryId = remoteReplyTo,
                quoteExcerpt = null,
                attachmentsJson = "[]",
                updatedAt = remote?.resolvedUpdatedAtMs() ?: System.currentTimeMillis()
            )
            runCatching { db.draftDao().upsertDraft(hydrated) }
            return hydrated
        }
        return local
    }

    suspend fun saveDraft(
        agentId: String,
        text: String,
        quoteEntryId: String?,
        quoteExcerpt: String?,
        attachments: List<DraftAttachment>
    ) {
        val key = HostKeyHelper.scopedKey(currentHostId, agentId)
        if (text.isBlank() && quoteEntryId == null && attachments.isEmpty()) {
            db.draftDao().deleteDraft(key)
            scheduleRemoteDraftSync(key, agentId, text = "", replyTo = null)
            return
        }
        db.draftDao().upsertDraft(
            DraftEntity(
                draftKey = key,
                hostId = currentHostId,
                agentId = agentId,
                text = text,
                quoteEntryId = quoteEntryId,
                quoteExcerpt = quoteExcerpt,
                attachmentsJson = json.encodeToString(attachments),
                updatedAt = System.currentTimeMillis()
            )
        )
        scheduleRemoteDraftSync(key, agentId, text = text, replyTo = quoteEntryId)
    }

    /**
     * Non-cancellable draft save launched on [ChatRepository]'s application scope so calling it from
     * Compose `DisposableEffect.onDispose` or `Lifecycle.Event.ON_STOP` never drops typed text.
     */
    fun saveDraftAsync(
        agentId: String,
        text: String,
        quoteEntryId: String?,
        quoteExcerpt: String?,
        attachments: List<DraftAttachment>
    ) {
        scope.launch {
            withContext(NonCancellable) {
                runCatching { saveDraft(agentId, text, quoteEntryId, quoteExcerpt, attachments) }
            }
        }
    }

    suspend fun clearDraft(
        agentId: String,
        targetHostId: String = currentHostId,
        expectedEpoch: Long = sessionEpoch.get()
    ) {
        val key = HostKeyHelper.scopedKey(targetHostId, agentId)
        db.draftDao().deleteDraft(key)
        pendingDraftSyncJobs.remove(key)?.cancel()
        if (targetHostId == currentHostId && sessionEpoch.get() == expectedEpoch) {
            scope.launch {
                withContext(NonCancellable) {
                    if (sessionEpoch.get() == expectedEpoch && targetHostId == currentHostId) {
                        runCatching { api.clearAgentDraft(agentId) }
                    }
                }
            }
        }
    }

    private fun scheduleRemoteDraftSync(
        key: String,
        agentId: String,
        text: String,
        replyTo: String?
    ) {
        pendingDraftSyncJobs.remove(key)?.cancel()
        val job = scope.launch {
            delay(800L)
            runCatching {
                if (text.isBlank() && replyTo.isNullOrBlank()) {
                    api.clearAgentDraft(agentId)
                } else {
                    api.saveAgentDraft(agentId, text, replyTo)
                }
            }
        }
        pendingDraftSyncJobs[key] = job
    }

    // ---- Sending & Split Outbox Lanes (Text Lane vs Attachment Upload Lane) ----

    internal fun classifyOutboxLane(item: OutboxItemEntity): OutboxLane =
        classifyOutboxItemLane(item)

    fun launchSendMessage(
        agentId: String,
        promptText: String,
        attachments: List<DraftAttachment>,
        replyTo: String? = null,
        onOptimisticInserted: (() -> Unit)? = null
    ): Job = scope.launch {
        sendMessage(
            agentId = agentId,
            promptText = promptText,
            attachments = attachments,
            replyTo = replyTo,
            onOptimisticInserted = onOptimisticInserted
        )
    }

    suspend fun sendMessage(
        agentId: String,
        promptText: String,
        attachments: List<DraftAttachment>,
        replyTo: String? = null,
        onOptimisticInserted: (() -> Unit)? = null
    ) {
        val nonce = UUID.randomUUID().toString()
        val outboxId = UUID.randomUUID().toString()
        val now = System.currentTimeMillis()
        dev.rokbot.app.live.TaskDescriptionFormatter.summarizeUserPromptForTask(promptText, 44)?.let { hint ->
            lastUserTaskHints[agentId] = hint
        }
        runCatching { dev.rokbot.app.live.LiveActivityManager.onUserTaskHint(agentId, promptText) }
        val committedPaths = attachments.mapNotNull { it.committedPath }.toMutableList()
        val names = attachments.map { it.name }.toMutableList()
        val pendingItems = attachments.filter { it.committedPath == null }.map {
            PendingUploadItem(it.uploadId, it.localUri, it.name, it.size, null, it.mimeType, it.durationMs, it.width, it.height)
        }
        val optimisticAttachments = attachments.map { att ->
            AttachmentRef(
                path = att.committedPath ?: att.localUri,
                url = att.localUri.takeIf { it.isNotBlank() },
                fileName = att.name,
                mimeType = att.mimeType,
                sizeBytes = att.size,
                durationMs = att.durationMs,
                width = att.width,
                height = att.height
            )
        }.takeIf { it.isNotEmpty() }
        val initialLocalStatus = computeOptimisticLocalStatus(_homeState.value.isOffline, eventStream.connectionState.value)

        val optimistic = TranscriptEntry(
            kind = "message",
            id = "local-$outboxId",
            seq = 0L,
            timestampMs = now,
            clientNonce = nonce,
            role = "user",
            content = promptText,
            replyTo = replyTo,
            attachments = optimisticAttachments,
            localStatus = initialLocalStatus
        )
        upsertLocalEntry(optimistic, agentId)
        onOptimisticInserted?.invoke()
        explicitlyUnreadAgents.remove(agentId)
        localReadWatermarks[agentId] = maxOf(now, localReadWatermarks[agentId] ?: 0L)
        savePersistedChatPosition(agentId = agentId, lastReadEntryId = optimistic.id, unreadCount = 0)
        _homeState.update { st ->
            val target = st.agents.find { it.id == agentId }
            if (target != null && (target.hasUnread || target.unreadCount > 0 || target.lastViewedAt < now)) {
                st.copy(
                    agents = st.agents.map { ag ->
                        if (ag.id == agentId) {
                            ag.copy(hasUnread = false, unreadCount = 0, lastViewedAt = maxOf(ag.lastViewedAt, now))
                        } else ag
                    }
                )
            } else {
                st
            }
        }
        // Sending a new user turn invalidates previous-turn AI chips & dismissal immediately.
        inMemoryDismissedKeys.remove(agentId)
        suggestionsSeq.incrementAndGet()
        if (activeAgentId == agentId) {
            _chatState.update { cur ->
                if (cur.agentId == agentId) {
                    cur.copy(
                        unreadAnchorEntryId = null,
                        initialLastViewedAt = 0L,
                        suggestions = null,
                        isSuggestionsLoading = false,
                        suggestionsDismissed = false
                    )
                } else cur
            }
        }

        val targetHostId = currentHostId
        val sendEpoch = sessionEpoch.get()
        var item = OutboxItemEntity(
            id = outboxId,
            hostId = targetHostId,
            agentId = agentId,
            clientNonce = nonce,
            prompt = promptText,
            attachmentPathsJson = json.encodeToString(committedPaths),
            attachmentNamesJson = json.encodeToString(names),
            pendingUploadsJson = json.encodeToString(pendingItems),
            attempts = 0,
            nextAttemptAt = now,
            lastError = null,
            permanentFailure = false,
            createdAt = now,
            replyTo = replyTo
        )
        withContext(NonCancellable) {
            db.outboxDao().upsertItem(item)
        }

        // Execute upload & send inside repository scope so leaving ChatScreen mid-upload cannot cancel it.
        inFlightSendNonces.add(nonce)
        val sendJob = scope.launch {
            try {
                if (pendingItems.isNotEmpty()) {
                    // Route attachment uploads onto the dedicated UPLOAD lane so large uploads never block fast text replies.
                    try {
                        val uploadedPaths = mutableListOf<String>()
                        val remainingPending = pendingItems.toMutableList()
                        val iter = remainingPending.iterator()
                        while (iter.hasNext()) {
                            if (sessionEpoch.get() != sendEpoch) return@launch
                            val p = iter.next()
                            val uri = Uri.parse(p.localUri)
                            val (committed, displayName, _) = uploadUriAttachment(
                                agentId = agentId,
                                uri = uri,
                                uploadId = p.uploadId.ifBlank { UUID.randomUUID().toString() }
                            ) {}
                            uploadedPaths.add(committed)
                            if (displayName.isNotBlank() && displayName !in names) {
                                names.add(displayName)
                            }
                            iter.remove()
                            item = item.copy(
                                attachmentPathsJson = json.encodeToString(committedPaths + uploadedPaths),
                                attachmentNamesJson = json.encodeToString(names),
                                pendingUploadsJson = json.encodeToString(remainingPending)
                            )
                            withContext(NonCancellable) {
                                db.outboxDao().upsertItem(item)
                            }
                        }
                        if (sessionEpoch.get() != sendEpoch) return@launch
                        committedPaths.addAll(uploadedPaths)
                        val response = api.sendPrompt(
                            agentId = agentId,
                            clientNonce = nonce,
                            prompt = promptText,
                            attachmentPaths = committedPaths,
                            attachmentNames = names,
                            replyTo = replyTo
                        )
                        withContext(NonCancellable) {
                            if (sessionEpoch.get() == sendEpoch) {
                                applyAdmittedEntries(agentId, response.entries)
                                // Keep an unreconciled optimistic bubble alive across any concurrent refresh that started before HTTP 200.
                                synchronized(pendingEntriesLock) {
                                    if (pendingTranscriptMap.containsKey(optimistic.id)) {
                                        recordEntryRevisionLocked(agentId, optimistic.id)
                                    }
                                }
                                onPromptAcceptedWhileMaybeDisconnected(agentId, outboxId, optimistic)
                            }
                            db.outboxDao().deleteItem(outboxId)
                            clearDraft(agentId, targetHostId, expectedEpoch = sendEpoch)
                        }
                    } catch (e: Throwable) {
                        if (e is CancellationException) throw e
                        val isPerm = (e as? HostHttpException)?.isPermanentClientError == true
                        val failedItem = item.copy(
                            attempts = 1,
                            nextAttemptAt = now + 2000L,
                            lastError = e.message ?: "Upload/send failed",
                            permanentFailure = isPerm
                        )
                        withContext(NonCancellable) {
                            db.outboxDao().upsertItem(failedItem)
                            if (sessionEpoch.get() == sendEpoch) {
                                upsertLocalEntry(
                                    optimistic.copy(
                                        localStatus = "failed",
                                        localError = failedItem.lastError
                                    ),
                                    agentId
                                )
                            }
                        }
                        if (!isPerm && sessionEpoch.get() == sendEpoch) {
                            scheduleUploadLaneSweep(2000L)
                        }
                    }
                } else {
                    // Fast TEXT lane directly
                    try {
                        if (sessionEpoch.get() != sendEpoch) return@launch
                        val response = api.sendPrompt(
                            agentId = agentId,
                            clientNonce = nonce,
                            prompt = promptText,
                            attachmentPaths = committedPaths,
                            attachmentNames = names,
                            replyTo = replyTo
                        )
                        withContext(NonCancellable) {
                            if (sessionEpoch.get() == sendEpoch) {
                                applyAdmittedEntries(agentId, response.entries)
                                // Keep an unreconciled optimistic bubble alive across any concurrent refresh that started before HTTP 200.
                                synchronized(pendingEntriesLock) {
                                    if (pendingTranscriptMap.containsKey(optimistic.id)) {
                                        recordEntryRevisionLocked(agentId, optimistic.id)
                                    }
                                }
                                onPromptAcceptedWhileMaybeDisconnected(agentId, outboxId, optimistic)
                            }
                            db.outboxDao().deleteItem(outboxId)
                            clearDraft(agentId, targetHostId, expectedEpoch = sendEpoch)
                        }
                    } catch (e: Throwable) {
                        if (e is CancellationException) throw e
                        val isPerm = (e as? HostHttpException)?.isPermanentClientError == true
                        val failedItem = item.copy(
                            attempts = 1,
                            nextAttemptAt = now + 2000L,
                            lastError = e.message ?: "Send failed",
                            permanentFailure = isPerm
                        )
                        withContext(NonCancellable) {
                            db.outboxDao().upsertItem(failedItem)
                            if (sessionEpoch.get() == sendEpoch) {
                                upsertLocalEntry(
                                    optimistic.copy(
                                        localStatus = "failed",
                                        localError = failedItem.lastError
                                    ),
                                    agentId
                                )
                            }
                        }
                        if (!isPerm && sessionEpoch.get() == sendEpoch) {
                            scheduleTextLaneSweep(2000L)
                        }
                    }
                }
            } finally {
                inFlightSendNonces.remove(nonce)
            }
        }
        sendJob.invokeOnCompletion { inFlightSendNonces.remove(nonce) }
        sendJob.join()
    }

    suspend fun retryFailedMessage(entryId: String) {
        val outboxId = entryId.removePrefix("local-")
        val retryEpoch = sessionEpoch.get()
        val items = db.outboxDao().getOutbox(currentHostId)
        val item = items.find { it.id == outboxId } ?: return
        db.outboxDao().upsertItem(item.copy(permanentFailure = false, nextAttemptAt = System.currentTimeMillis()))
        upsertLocalEntry(
            TranscriptEntry(
                kind = "message",
                id = entryId,
                seq = 0L,
                timestampMs = item.createdAt,
                clientNonce = item.clientNonce,
                role = "user",
                content = item.prompt,
                attachments = buildOutboxAttachments(item).takeIf { it.isNotEmpty() },
                localStatus = "sending",
                localError = null
            ),
            item.agentId
        )
        processOutboxItem(item, expectedEpoch = retryEpoch)
    }

    suspend fun discardFailedMessage(entryId: String) {
        val outboxId = entryId.removePrefix("local-")
        db.outboxDao().deleteItem(outboxId)
        removeEntriesLocally(listOf(entryId))
    }

    /** Cancels a pending/sending/failed outbox entry, removes its local bubble, and returns the cancelled item. */
    suspend fun cancelOutboxItem(entryId: String): OutboxItemEntity? {
        val outboxId = entryId.removePrefix("local-")
        val existing = db.outboxDao().getOutbox(currentHostId).find { it.id == outboxId }
        db.outboxDao().deleteItem(outboxId)
        removeEntriesLocally(listOf(entryId))
        return existing
    }

    private fun onPromptAcceptedWhileMaybeDisconnected(
        agentId: String,
        outboxId: String,
        optimistic: TranscriptEntry
    ) {
        _homeState.update { if (it.isOffline) it.copy(isOffline = false) else it }
        val localKey = "local-$outboxId"
        val cur = synchronized(pendingEntriesLock) { pendingTranscriptMap[localKey] }
        if (cur != null && cur.localStatus == "queued") {
            upsertLocalEntry(cur.copy(localStatus = "sending", localError = null), agentId)
        } else if (optimistic.localStatus == "queued") {
            upsertLocalEntry(optimistic.copy(localStatus = "sending", localError = null), agentId)
        }
        if (eventStream.connectionState.value != StreamConnectionState.CONNECTED) {
            if (eventStream.isConnectAttemptStale(2_500L)) {
                eventStream.triggerReconnect(forceRefresh = false)
                lastEventStreamWakeAtMs = System.currentTimeMillis()
            }
            scope.launch(Dispatchers.IO) {
                delay(350L)
                val stillLocal = synchronized(pendingEntriesLock) { pendingTranscriptMap.containsKey(localKey) }
                if (activeAgentId == agentId && stillLocal) {
                    runCatching { refreshActiveChat(agentId, force = true) }
                }
            }
        }
    }

    private fun scheduleOutboxRetrySweep(delayMs: Long = 500L, ignoreBackoff: Boolean = false) {
        scheduleTextLaneSweep(delayMs, ignoreBackoff)
        scheduleUploadLaneSweep(delayMs, ignoreBackoff)
    }

    internal fun scheduleTextLaneSweep(delayMs: Long = 500L, ignoreBackoff: Boolean = false) {
        scheduleLaneSweep(OutboxLane.TEXT, delayMs, ignoreBackoff)
    }

    internal fun scheduleUploadLaneSweep(delayMs: Long = 500L, ignoreBackoff: Boolean = false) {
        scheduleLaneSweep(OutboxLane.UPLOAD, delayMs, ignoreBackoff)
    }

    private fun scheduleLaneSweep(lane: OutboxLane, delayMs: Long, ignoreBackoff: Boolean) {
        val isUpload = lane == OutboxLane.UPLOAD
        if (isUpload) {
            uploadLaneRetryJob?.cancel()
        } else {
            textLaneRetryJob?.cancel()
        }
        val timerJob = scope.launch {
            if (delayMs > 0L) delay(delayMs)
            ensureActive()
            // Launch the lane sweep as a sibling on repository scope so subsequent timer reschedules
            // never cancel an already running processOutboxItem().
            val worker = scope.launch {
                runLaneSweep(lane, ignoreBackoff)
            }
            worker.join()
        }
        if (isUpload) {
            uploadLaneRetryJob = timerJob
        } else {
            textLaneRetryJob = timerJob
        }
    }

    internal suspend fun runLaneSweep(lane: OutboxLane, ignoreBackoff: Boolean) {
        val isUpload = lane == OutboxLane.UPLOAD
        val mutex = if (isUpload) uploadLaneMutex else textLaneMutex
        mutex.withLock {
            _outboxLanesState.update {
                if (isUpload) it.copy(uploadLaneBusy = true) else it.copy(textLaneBusy = true)
            }
            try {
                val sweepHostId = currentHostId
                val sweepEpoch = sessionEpoch.get()
                val all = db.outboxDao().getOutbox(sweepHostId)
                    .filter { classifyOutboxItemLane(it) == lane && !it.permanentFailure && it.attempts < 5 }
                if (sessionEpoch.get() != sweepEpoch || currentHostId != sweepHostId) return
                val byAgent = all.groupBy { it.agentId }
                for ((_, queue) in byAgent) {
                    if (sessionEpoch.get() != sweepEpoch || currentHostId != sweepHostId) break
                    val head = queue.firstOrNull() ?: continue
                    if (head.clientNonce in inFlightSendNonces) continue
                    if (!ignoreBackoff && head.nextAttemptAt > System.currentTimeMillis()) continue
                    processOutboxItem(head, expectedEpoch = sweepEpoch)
                }
            } finally {
                _outboxLanesState.update {
                    if (isUpload) it.copy(uploadLaneBusy = false) else it.copy(textLaneBusy = false)
                }
            }
        }
    }

    internal suspend fun processOutboxItem(
        item: OutboxItemEntity,
        expectedEpoch: Long = sessionEpoch.get()
    ) {
        var current = item
        val sendEpoch = expectedEpoch
        val lane = classifyOutboxLane(current)
        if (sessionEpoch.get() != sendEpoch || current.hostId != currentHostId) return
        if (!inFlightSendNonces.add(current.clientNonce)) return
        try {
            if (sessionEpoch.get() != sendEpoch || current.hostId != currentHostId) return
            val accepted = api.promptAcceptanceStatus(current.agentId, current.clientNonce)
            if (accepted != null && accepted.accepted) {
                withContext(NonCancellable) {
                    if (sessionEpoch.get() == sendEpoch) {
                        applyAdmittedEntries(current.agentId, accepted.entries)
                        synchronized(pendingEntriesLock) {
                            if (pendingTranscriptMap.containsKey("local-${current.id}") && activeAgentId == current.agentId) {
                                recordEntryRevisionLocked(current.agentId, "local-${current.id}")
                            }
                        }
                    }
                    db.outboxDao().deleteItem(current.id)
                    clearDraft(current.agentId, current.hostId, expectedEpoch = sendEpoch)
                }
                return
            }
            val paths = runCatching { json.decodeFromString<List<String>>(current.attachmentPathsJson) }
                .getOrDefault(emptyList()).toMutableList()
            val names = runCatching { json.decodeFromString<List<String>>(current.attachmentNamesJson) }
                .getOrDefault(emptyList()).toMutableList()
            val pending = runCatching { json.decodeFromString<List<PendingUploadItem>>(current.pendingUploadsJson) }
                .getOrDefault(emptyList())
            if (pending.isNotEmpty()) {
                val remaining = pending.toMutableList()
                val iter = remaining.iterator()
                while (iter.hasNext()) {
                    if (sessionEpoch.get() != sendEpoch || current.hostId != currentHostId) return
                    val p = iter.next()
                    if (!p.committedPath.isNullOrBlank()) {
                        if (p.committedPath !in paths) paths.add(p.committedPath)
                        iter.remove()
                        continue
                    }
                    if (p.localUri.isBlank()) {
                        iter.remove()
                        continue
                    }
                    val (committed, displayName, _) = uploadUriAttachment(
                        agentId = current.agentId,
                        uri = Uri.parse(p.localUri),
                        uploadId = p.uploadId.ifBlank { UUID.randomUUID().toString() }
                    ) {}
                    paths.add(committed)
                    if (displayName.isNotBlank() && displayName !in names) {
                        names.add(displayName)
                    }
                    iter.remove()
                    current = current.copy(
                        attachmentPathsJson = json.encodeToString(paths),
                        attachmentNamesJson = json.encodeToString(names),
                        pendingUploadsJson = json.encodeToString(remaining)
                    )
                    withContext(NonCancellable) {
                        db.outboxDao().upsertItem(current)
                    }
                }
            }
            if (sessionEpoch.get() != sendEpoch || current.hostId != currentHostId) return
            val response = api.sendPrompt(
                agentId = current.agentId,
                clientNonce = current.clientNonce,
                prompt = current.prompt,
                attachmentPaths = paths,
                attachmentNames = names,
                replyTo = current.replyTo
            )
            withContext(NonCancellable) {
                if (sessionEpoch.get() == sendEpoch) {
                    applyAdmittedEntries(current.agentId, response.entries)
                    synchronized(pendingEntriesLock) {
                        if (pendingTranscriptMap.containsKey("local-${current.id}") && activeAgentId == current.agentId) {
                            recordEntryRevisionLocked(current.agentId, "local-${current.id}")
                        }
                    }
                }
                db.outboxDao().deleteItem(current.id)
                clearDraft(current.agentId, current.hostId, expectedEpoch = sendEpoch)
            }
        } catch (e: Throwable) {
            if (e is CancellationException) throw e
            val isPerm = (e as? HostHttpException)?.isPermanentClientError == true
            val attempts = current.attempts + 1
            val backoff = min(60_000L, 2000L * (1L shl min(attempts - 1, 5)))
            val updated = current.copy(
                attempts = attempts,
                nextAttemptAt = System.currentTimeMillis() + backoff,
                lastError = e.message ?: "Send failed",
                permanentFailure = isPerm
            )
            withContext(NonCancellable) {
                db.outboxDao().upsertItem(updated)
                if (sessionEpoch.get() == sendEpoch && activeAgentId == current.agentId) {
                    upsertLocalEntry(
                        TranscriptEntry(
                            kind = "message",
                            id = "local-${current.id}",
                            seq = 0L,
                            timestampMs = current.createdAt,
                            clientNonce = current.clientNonce,
                            role = "user",
                            content = current.prompt,
                            replyTo = current.replyTo,
                            attachments = buildOutboxAttachments(updated).takeIf { it.isNotEmpty() },
                            localStatus = "failed",
                            localError = updated.lastError
                        ),
                        current.agentId
                    )
                }
            }
            if (!isPerm && attempts < 5 && sessionEpoch.get() == sendEpoch) {
                if (lane == OutboxLane.UPLOAD) scheduleUploadLaneSweep(backoff)
                else scheduleTextLaneSweep(backoff)
            }
        } finally {
            inFlightSendNonces.remove(current.clientNonce)
        }
    }

    private fun applyAdmittedEntries(agentId: String, entries: List<TranscriptEntry>) {
        if (entries.isEmpty() || agentId.isBlank()) return
        if (activeAgentId == agentId) {
            synchronized(pendingEntriesLock) {
                for (entry in entries) {
                    val reconciledKeys = pendingTranscriptMap.values
                        .filter { isUserOptimisticEntryId(it.id) && shouldReconcileOptimisticEntry(it, entry) }
                        .map { it.id }
                    reconciledKeys.forEach { pendingTranscriptMap.remove(it) }
                    removePendingOptimisticMatchingLocked(agentId, entry)
                    pendingTranscriptMap[entry.id] = entry
                    recordEntryRevisionLocked(agentId, entry.id)
                }
            }
            flushTranscriptState(agentId)
        } else {
            val updatedTail: List<TranscriptEntry>
            synchronized(pendingEntriesLock) {
                entries.forEach { removePendingOptimisticMatchingLocked(agentId, it) }
                var tail = agentTranscriptCache[agentId].orEmpty()
                for (entry in entries) {
                    tail = upsertCachedTranscriptEntry(tail, entry, maxEntries = 80)
                }
                updatedTail = tail
            }
            cacheTranscriptTail(agentId, updatedTail)
            scheduleBackgroundTailPersist(agentId, updatedTail)
        }
    }

    private fun removePendingOptimisticMatchingLocked(agentId: String, entry: TranscriptEntry) {
        val table = pendingOptimisticByAgent[agentId] ?: return
        val iterator = table.entries.iterator()
        while (iterator.hasNext()) {
            val local = iterator.next().value
            if (shouldReconcileOptimisticEntry(local, entry)) iterator.remove()
        }
        if (table.isEmpty()) pendingOptimisticByAgent.remove(agentId)
    }

    // ---- Delete messages (optimistic collapse + rollback on error) ----

    suspend fun deleteMessages(agentId: String, ids: List<String>): Result<DeleteMessagesResponse> {
        val plan: DeleteRollbackPlan
        synchronized(pendingEntriesLock) {
            recordRemovedRevisionsLocked(agentId, ids)
            plan = prepareDeleteRollback(
                agentId = agentId,
                ids = ids,
                activeAgentId = activeAgentId,
                pendingTranscriptMap = pendingTranscriptMap,
                pendingOptimisticByAgent = pendingOptimisticByAgent
            )
        }
        if (activeAgentId == agentId) {
            flushTranscriptState(agentId)
        }
        return try {
            val res = api.deleteMessages(agentId, ids)
            Result.success(res)
        } catch (e: Throwable) {
            var restoredActiveIds: List<String> = emptyList()
            var inactiveTail: List<TranscriptEntry>? = null
            synchronized(pendingEntriesLock) {
                val outcome = applyDeleteRollback(
                    plan = plan,
                    activeAgentId = activeAgentId,
                    pendingTranscriptMap = pendingTranscriptMap,
                    pendingOptimisticByAgent = pendingOptimisticByAgent,
                    agentTranscriptCache = agentTranscriptCache
                )
                restoredActiveIds = outcome.restoredActiveIds
                inactiveTail = outcome.inactiveTail
            }
            if (restoredActiveIds.isNotEmpty() && activeAgentId == agentId) {
                synchronized(pendingEntriesLock) {
                    restoredActiveIds.forEach { recordEntryRevisionLocked(agentId, it) }
                }
                flushTranscriptState(agentId)
            }
            inactiveTail?.let { tail ->
                cacheTranscriptTail(agentId, tail)
                scheduleBackgroundTailPersist(agentId, tail)
            }
            Result.failure(e)
        }
    }

    // ---- Suggestions & Offline Settings Cache ----

    private fun suggestionSettingsCacheKey(hostId: String): String = "suggestion_settings_cache_v2_$hostId"

    private fun loadSuggestionSettingsCache(hostId: String): SuggestionSettings {
        val raw = runCatching { Storage.getStringPref(context, suggestionSettingsCacheKey(hostId), "") }.getOrDefault("")
        if (raw.isBlank()) return SuggestionSettings()
        return runCatching { json.decodeFromString<SuggestionSettings>(raw) }.getOrDefault(SuggestionSettings())
    }

    private fun saveSuggestionSettingsCache(hostId: String, settings: SuggestionSettings) {
        runCatching { Storage.setStringPref(context, suggestionSettingsCacheKey(hostId), json.encodeToString(settings)) }
    }

    fun updateSuggestionSettingsLocal(settings: SuggestionSettings) {
        saveSuggestionSettingsCache(currentHostId, settings)
        _homeState.update { it.copy(suggestionSettings = settings) }
    }

    suspend fun refreshSuggestionSettings(): Result<SuggestionSettings> = runCatching {
        val fresh = api.getSuggestionSettings()
        suggestionSettingsSyncedAtMs = System.currentTimeMillis()
        updateSuggestionSettingsLocal(fresh)
        fresh
    }

    suspend fun refreshSuggestionSettingsIfStale(force: Boolean = false) {
        val now = System.currentTimeMillis()
        if (!force && suggestionSettingsSyncedAtMs > 0L && now - suggestionSettingsSyncedAtMs < 15_000L) return
        if (!Storage.isPaired(context)) return
        runCatching { refreshSuggestionSettings() }
    }

    private fun syncSuggestionSettingsFromResponse(res: SuggestionsResponse) {
        val current = _homeState.value.suggestionSettings
        val preservePhrases = res.quickPhrases.isEmpty() && (res.source == "busy" || res.source == "model-error")
        val next = current.copy(
            enabled = res.enabled,
            aiEnabled = res.aiEnabled,
            completionEnabled = res.completionEnabled ?: current.completionEnabled,
            learningEnabled = res.learningEnabled,
            localCompletionEnabled = res.localCompletionEnabled,
            displayStyle = if (res.displayStyle == "popover" || res.displayStyle == "strip") res.displayStyle else current.displayStyle,
            quickPhrases = if (preservePhrases) current.quickPhrases else res.quickPhrases
        )
        if (next != current) {
            updateSuggestionSettingsLocal(next)
        }
        suggestionSettingsSyncedAtMs = System.currentTimeMillis()
    }

    private fun isCacheableSuggestionsResponse(res: SuggestionsResponse): Boolean {
        if (res.source == "phrases-only") return true
        if (res.source == "model") {
            return res.aiSuggestions.isNotEmpty() ||
                res.frequentSuggestions.isNotEmpty() ||
                res.items.any { it.type != "phrase" && it.type != "quick_phrase" } ||
                res.suggestions.isNotEmpty()
        }
        return false
    }

    private fun lookupPreservedSuggestions(agentId: String, lastEntryId: String): SuggestionsResponse? {
        val existingChat = _chatState.value
        if (existingChat.agentId == agentId && existingChat.suggestions != null) {
            return existingChat.suggestions
        }
        val latest = suggestionsByAgentLatest[agentId] ?: return null
        val ageOk = System.currentTimeMillis() - latest.atMs < 24 * 60 * 60_000L
        if (!ageOk) return null
        if (lastEntryId.isNotEmpty() && latest.lastEntryId.isNotEmpty() && latest.lastEntryId != lastEntryId) {
            return null
        }
        return latest.response
    }

    private suspend fun prefetchSuggestionsIntoCache(agentId: String) {
        if (agentId.isBlank() || !Storage.isPaired(context)) return
        loadSuggestions(agentId, quotes = emptyList(), force = false, isPrefetch = true)
    }

    /** Invalidates suggestion caches and refreshes both settings and active chat suggestions. */
    fun invalidateSuggestionsAndRefresh() {
        val agent = activeAgentId
        synchronized(suggestionsLock) {
            suggestionsCache.clear()
            lastSuggestionsKey = null
            lastSuggestionsAtMs = 0L
        }
        suggestionsByAgentLatest.clear()
        suggestionSettingsSyncedAtMs = 0L
        if (!agent.isNullOrBlank()) {
            clearSuggestionsDismissed(agent)
            _chatState.update { it.copy(suggestions = null, inlineCompletion = "") }
        }
        scope.launch {
            runCatching { refreshSuggestionSettings() }
            if (!agent.isNullOrBlank() && activeAgentId == agent) {
                loadSuggestions(agent, force = true, isPrefetch = false)
            }
        }
    }

    // ---- Per-Bot Voice Preferences (LRU 100) ----

    private fun voicePrefsKey(hostId: String): String = "voice_prefs_lru_$hostId"

    private fun loadVoicePrefsMap(hostId: String): LinkedHashMap<String, VoicePreference> {
        val raw = runCatching { Storage.getStringPref(context, voicePrefsKey(hostId), "") }.getOrDefault("")
        if (raw.isBlank()) return LinkedHashMap()
        return runCatching {
            val decoded = json.decodeFromString<Map<String, VoicePreference>>(raw)
            LinkedHashMap(decoded)
        }.getOrDefault(LinkedHashMap())
    }

    fun getBotVoicePreference(agentId: String): VoicePreference? {
        return loadVoicePrefsMap(currentHostId)[agentId]
    }

    fun saveBotVoicePreference(agentId: String, voiceId: String?, speed: Float?) {
        val hostId = currentHostId
        val map = loadVoicePrefsMap(hostId)
        val cleanId = voiceId?.trim()?.takeIf { it.isNotEmpty() }
        val cleanSpeed = speed?.takeIf { it in 0.5f..2.0f }
        map.remove(agentId)
        if (cleanId != null || cleanSpeed != null) {
            map[agentId] = VoicePreference(id = cleanId, speed = cleanSpeed)
            while (map.size > 100) {
                val oldestKey = map.entries.firstOrNull()?.key ?: break
                map.remove(oldestKey)
            }
        }
        runCatching { Storage.setStringPref(context, voicePrefsKey(hostId), json.encodeToString<Map<String, VoicePreference>>(map)) }
    }

    suspend fun createVoiceSessionWithPreference(
        agentId: String,
        incomingCallId: String? = null
    ): VoiceSessionResponse {
        val pref = getBotVoicePreference(agentId)
        return api.createVoiceSession(
            agentId = agentId,
            voiceId = pref?.resolvedId,
            speed = pref?.speed,
            incomingCallId = incomingCallId
        )
    }

    fun dismissIncomingCall(callId: String? = null) {
        val cur = _activeIncomingCall.value
        if (cur != null && (callId == null || cur.callId == callId)) {
            _activeIncomingCall.value = null
        }
        dev.rokbot.nativeapp.NotificationService.cancelIncomingCallNotification(context)
    }

    fun presentIncomingCallFromIntent(event: IncomingVoiceCallEvent) {
        val now = System.currentTimeMillis()
        if (event.expiresAtMs > 0L && event.expiresAtMs <= now) {
            dev.rokbot.nativeapp.NotificationService.cancelIncomingCallNotification(context)
            return
        }
        dev.rokbot.nativeapp.NotificationService.cancelIncomingCallNotification(context)
        _activeIncomingCall.value = event
        scope.launch(Dispatchers.IO) {
            refreshActiveIncomingCall()
        }
    }

    fun acceptIncomingCallById(callId: String) {
        dismissIncomingCall(callId)
        scope.launch(Dispatchers.IO) {
            runCatching { api.respondIncomingCall(callId, "accept") }
        }
    }

    fun acceptIncomingCall(call: IncomingVoiceCallEvent) {
        acceptIncomingCallById(call.callId)
    }

    fun declineIncomingCall(call: IncomingVoiceCallEvent) {
        dismissIncomingCall(call.callId)
        scope.launch(Dispatchers.IO) {
            runCatching { api.respondIncomingCall(call.callId, "decline") }
        }
    }

    suspend fun refreshActiveIncomingCall() {
        if (!homeState.value.isPaired) return
        val call = runCatching { api.getActiveIncomingCall() }.getOrNull()
        if (call != null) {
            _activeIncomingCall.value = call
        }
    }

    fun showDebugIncomingCall(
        agentId: String? = null,
        agentName: String? = null,
        reason: String? = null,
        urgent: Boolean = false
    ) {
        val matched = agentId?.let { id -> homeState.value.agents.firstOrNull { it.id == id } }
            ?: homeState.value.agents.firstOrNull { !it.isGroup }
        val resolvedId = agentId?.takeIf { it.isNotBlank() } ?: matched?.id ?: "nova"
        val resolvedName = agentName?.takeIf { it.isNotBlank() } ?: matched?.name ?: "Nova"
        val zh = dev.rokbot.nativeapp.Localize.isChinese(context)
        _activeIncomingCall.value = IncomingVoiceCallEvent(
            callId = "debug-${UUID.randomUUID().toString().take(8)}",
            agentId = resolvedId,
            agentName = resolvedName,
            agentTitle = matched?.title?.takeIf { it.isNotBlank() } ?: if (zh) "AI 专属助理" else "AI Assistant",
            avatarColor = matched?.avatarColor?.takeIf { it.isNotBlank() } ?: "#3B82F6",
            avatarShape = matched?.avatarShape?.takeIf { it.isNotBlank() } ?: "orb",
            avatarStyle = matched?.avatarStyle,
            avatarUrl = matched?.avatarUrl,
            reason = reason?.takeIf { it.isNotBlank() }
                ?: if (zh) "部署已完成，有个上线细节想和你快速确认一下" else "Deployment is complete — quick detail to confirm with you",
            urgent = urgent
        )
    }

    fun recordAndInsertOptimisticVoiceCallReceipt(
        agentId: String,
        callId: String,
        startedAtMs: Long,
        endedAtMs: Long,
        durationMs: Long,
        turns: List<VoiceCallTurn>,
        summary: String? = null,
        ending: String? = "user-ended"
    ) {
        val cleanCallId = callId.ifBlank { UUID.randomUUID().toString() }
        val resolvedSummary = summary?.takeIf { it.isNotBlank() }
        val record = VoiceCallRecord(
            callId = cleanCallId,
            durationMs = durationMs.coerceAtLeast(0L),
            startedAtMs = startedAtMs,
            endedAtMs = endedAtMs,
            ending = ending,
            summary = resolvedSummary,
            turns = turns
        )
        val nextSeq = synchronized(pendingEntriesLock) {
            (pendingTranscriptMap.values.maxOfOrNull { it.seq } ?: 0L) + 1L
        }
        val optimistic = TranscriptEntry(
            kind = "voice-call",
            id = "local-vcall-$cleanCallId",
            seq = nextSeq,
            timestampMs = endedAtMs,
            clientNonce = cleanCallId,
            call = record,
            summary = resolvedSummary,
            durationMs = durationMs.coerceAtLeast(0L)
        )
        if (activeAgentId == agentId) {
            upsertLocalEntry(optimistic)
        } else {
            val existing = agentTranscriptCache[agentId].orEmpty().filterNot {
                it.id == optimistic.id || (it.call?.callId == cleanCallId)
            }
            agentTranscriptCache[agentId] = (existing + optimistic).takeLast(80)
        }
        VoiceCallCrashJournal.clear(context)
        if (_pendingCallCrashRecovery.value?.callId == cleanCallId) {
            _pendingCallCrashRecovery.value = null
        }
        scope.launch {
            withContext(NonCancellable) {
                runCatching {
                    val res = api.recordVoiceCall(
                        agentId = agentId,
                        callId = cleanCallId,
                        startedAtMs = startedAtMs,
                        endedAtMs = endedAtMs,
                        durationMs = durationMs.coerceAtLeast(0L),
                        turns = turns,
                        summary = resolvedSummary,
                        ending = ending
                    )
                    val serverEntryId = res.entryId?.takeIf { it.isNotBlank() }
                    if (serverEntryId != null && activeAgentId == agentId) {
                        synchronized(pendingEntriesLock) {
                            val local = pendingTranscriptMap.remove(optimistic.id)
                            if (local != null && !pendingTranscriptMap.containsKey(serverEntryId)) {
                                pendingTranscriptMap[serverEntryId] = local.copy(id = serverEntryId)
                                recordEntryRevisionLocked(agentId, serverEntryId)
                            }
                        }
                        flushTranscriptState(agentId)
                    }
                }
            }
        }
    }

    fun checkpointActiveVoiceCall(
        agentId: String,
        agentName: String,
        callId: String,
        startedAtMs: Long,
        turns: List<VoiceCallTurn>
    ) {
        if (agentId.isBlank() || callId.isBlank()) return
        VoiceCallCrashJournal.checkpoint(
            context,
            VoiceCallCrashJournalEntry(
                hostId = currentHostId,
                agentId = agentId,
                agentName = agentName,
                callId = callId,
                startedAtMs = startedAtMs,
                lastCheckpointAtMs = System.currentTimeMillis(),
                turns = turns
            )
        )
    }

    fun clearActiveVoiceCallJournal() {
        VoiceCallCrashJournal.clear(context)
        _pendingCallCrashRecovery.value = null
    }

    fun recoverInterruptedVoiceCall(): VoiceCallCrashJournalEntry? {
        val pending = _pendingCallCrashRecovery.value ?: VoiceCallCrashJournal.readPending(context, currentHostId)
            ?: return null
        val durationMs = (pending.lastCheckpointAtMs - pending.startedAtMs).coerceAtLeast(0L)
        recordAndInsertOptimisticVoiceCallReceipt(
            agentId = pending.agentId,
            callId = pending.callId,
            startedAtMs = pending.startedAtMs,
            endedAtMs = pending.lastCheckpointAtMs.coerceAtLeast(pending.startedAtMs),
            durationMs = durationMs,
            turns = pending.turns,
            ending = "recovered-after-crash"
        )
        _pendingCallCrashRecovery.value = null
        return pending
    }

    fun dismissInterruptedVoiceCall() {
        VoiceCallCrashJournal.clear(context)
        _pendingCallCrashRecovery.value = null
    }

    suspend fun loadSuggestions(
        agentId: String,
        quotes: List<Pair<String, String>> = emptyList(),
        force: Boolean = false,
        isPrefetch: Boolean = false,
        refresh: Boolean = false,
        excludeSuggestions: List<String> = emptyList()
    ) {
        if (agentId.isBlank() || !Storage.isPaired(context)) return
        if (isPrefetch && !force && !refresh) {
            val ag = _homeState.value.agents.find { it.id == agentId }
            val agBusy = ag?.isRunning == true || ag?.isComposingMessage == true
            val settings = _homeState.value.suggestionSettings
            if (agBusy || (suggestionSettingsSyncedAtMs > 0L && (!settings.enabled || !settings.aiEnabled))) {
                return
            }
        }
        val lastEntry = if (_chatState.value.agentId == agentId) {
            _chatState.value.entries.lastOrNull()
        } else {
            agentTranscriptCache[agentId]?.lastOrNull()
        }
        val lastId = lastEntry?.id.orEmpty()
        val lastFingerprint = if (lastEntry != null) {
            val contentLen = lastEntry.content?.length ?: 0
            val edited = lastEntry.editedAtMs ?: 0L
            val streamingFlag = if (lastEntry.isStreaming == true) 1 else 0
            "$lastId:$streamingFlag:$edited:$contentLen"
        } else {
            ""
        }
        val quoteSig = quotes.joinToString(",") { "${it.first}:${it.second}" }
        val stateKey = "$lastFingerprint|$quoteSig"
        if (force || refresh) {
            clearSuggestionsDismissed(agentId)
        } else if (isSuggestionsDismissed(agentId, "$lastId|$quoteSig")) {
            return
        }
        val locale = Localize.getEffectiveLocaleCode(context)
        val hostKey = "${api.currentHostStorageKey()}|$currentHostId"
        val cacheKey = "$hostKey|$agentId|$stateKey|$locale"
        val now = System.currentTimeMillis()
        val cachedHit = synchronized(suggestionsLock) {
            suggestionsCache[cacheKey]?.takeIf { now - it.atMs < 24 * 60 * 60_000L }
        }
        if (cachedHit != null && !force && !refresh && isCacheableSuggestionsResponse(cachedHit.response)) {
            if (activeAgentId == agentId) {
                _chatState.update {
                    if (it.agentId == agentId) it.copy(suggestions = cachedHit.response, isSuggestionsLoading = false) else it
                }
            }
            return
        }
        val currentSug = if (_chatState.value.agentId == agentId) _chatState.value.suggestions else null
        val shouldAllowRetry = currentSug == null ||
            currentSug.source in setOf("busy", "fallback", "model-error", "model-unavailable")
        synchronized(suggestionsLock) {
            if (!refresh && inFlightSuggestionsKey == cacheKey) {
                if (!isPrefetch && activeAgentId == agentId) {
                    _chatState.update { if (it.agentId == agentId) it.copy(isSuggestionsLoading = true) else it }
                }
                return
            }
            if (!force && !refresh && !shouldAllowRetry && lastSuggestionsKey == cacheKey && now - lastSuggestionsAtMs < 2000L && currentSug != null) {
                return
            }
            inFlightSuggestionsKey = cacheKey
        }
        val reqSeq = suggestionsSeq.incrementAndGet()
        if (!isPrefetch && activeAgentId == agentId) {
            _chatState.update { if (it.agentId == agentId) it.copy(isSuggestionsLoading = true) else it }
        }
        try {
            // Use prefetch=false so legacy Hosts return HTTP 200 with full payload into client cache instead of 202.
            val res = api.fetchSuggestions(
                agentId = agentId,
                lastEntryId = lastId.ifBlank { null },
                locale = locale,
                prefetch = false,
                quotes = quotes,
                refresh = refresh,
                excludeSuggestions = excludeSuggestions
            )
            // Drop foreign answers echoed for another Bot.
            if (!res.agentId.isNullOrBlank() && res.agentId != agentId) return
            syncSuggestionSettingsFromResponse(res)
            if (isCacheableSuggestionsResponse(res)) {
                val entry = CachedSuggestions(
                    key = cacheKey,
                    agentId = agentId,
                    lastEntryId = lastId,
                    response = res,
                    atMs = System.currentTimeMillis()
                )
                synchronized(suggestionsLock) {
                    suggestionsCache[cacheKey] = entry
                    lastSuggestionsKey = cacheKey
                    lastSuggestionsAtMs = entry.atMs
                }
                if (quotes.isEmpty()) {
                    suggestionsByAgentLatest[agentId] = entry
                }
            } else {
                synchronized(suggestionsLock) {
                    lastSuggestionsKey = cacheKey
                    lastSuggestionsAtMs = System.currentTimeMillis()
                }
            }
            if (activeAgentId == agentId && suggestionsSeq.get() == reqSeq) {
                val resolved = if (res.source == "busy" && res.quickPhrases.isEmpty()) {
                    res.copy(quickPhrases = _homeState.value.suggestionSettings.quickPhrases)
                } else {
                    res
                }
                _chatState.update {
                    if (it.agentId == agentId) it.copy(suggestions = resolved, isSuggestionsLoading = false) else it
                }
            }
        } catch (_: Throwable) {
            if (activeAgentId == agentId && suggestionsSeq.get() == reqSeq) {
                _chatState.update {
                    if (it.agentId == agentId) it.copy(isSuggestionsLoading = false) else it
                }
            }
        } finally {
            synchronized(suggestionsLock) {
                if (inFlightSuggestionsKey == cacheKey) inFlightSuggestionsKey = null
            }
        }
    }

    suspend fun markEntryUnread(agentId: String, entryId: String): Result<Unit> = runCatching {
        explicitlyUnreadAgents.add(agentId)
        localReadWatermarks.remove(agentId)
        api.setAgentUnread(agentId, true)
        val entries = _chatState.value.entries
        val idx = entries.indexOfFirst { it.id == entryId }
        val prevId = if (idx > 0) entries[idx - 1].id else null
        savePersistedChatPosition(agentId, lastReadEntryId = prevId, unreadCount = 1)
        _chatState.update { st ->
            if (st.agentId == agentId) st.copy(unreadAnchorEntryId = entryId) else st
        }
        _homeState.update { st ->
            st.copy(
                agents = st.agents.map { ag ->
                    if (ag.id == agentId) ag.copy(hasUnread = true, unreadCount = maxOf(1, ag.unreadCount)) else ag
                }
            )
        }
    }

    suspend fun reconnectAndAwait() {
        reconnectNow()
        manualReconnectJob?.join()
    }

    fun reconnectNow() {
        if (_homeState.value.isManualReconnecting) return
        offlineGraceCheckJob?.cancel()
        foregroundRetryRefreshJob?.cancel()
        manualReconnectJob?.cancel()
        settingsMutationEpoch.incrementAndGet()
        _homeState.update {
            it.copy(
                isLoading = it.agents.isEmpty(),
                isOffline = true,
                isManualReconnecting = true,
                reconnectErrorMessage = null
            )
        }
        manualReconnectJob = scope.launch(Dispatchers.IO) {
            api.invalidateGatewayCache()
            runCatching { api.okHttpClient.connectionPool.evictAll() }
            val tailcatPreferred = TailcatManager.shouldUseTailcatRoute(
                Storage.isTailcatEnabled(context),
                Storage.isPreferTailcat(context),
                Storage.getDirectFallbackUrl(context)
            )
            val tcProbe = if (tailcatPreferred) {
                runCatching { TailcatManager.get().probeAndRecover(context, 4000, false) }.getOrNull()
            } else {
                null
            }
            eventStream.triggerReconnect(forceRefresh = true)
            val healthResult = runCatching { api.getHealthWithRoute() }
            if (healthResult.isFailure) {
                val isZh = runCatching { Localize.isChinese(context) }.getOrDefault(false)
                val reason = humanizeReconnectFailure(
                    err = healthResult.exceptionOrNull(),
                    tailcatEnabled = tailcatPreferred,
                    tailcatReachable = tcProbe?.reachable,
                    isZh = isZh
                )
                settingsMutationEpoch.incrementAndGet()
                _homeState.update {
                    it.copy(
                        isLoading = false,
                        isOffline = true,
                        isManualReconnecting = false,
                        reconnectErrorMessage = reason
                    )
                }
                _reconnectFeedbackEvents.tryEmit(ReconnectFeedback(connected = false, detail = reason))
                return@launch
            }
            val routeHdr = healthResult.getOrNull()?.second?.takeIf { it.isNotBlank() }
            val resolvedRouteLabel = runCatching {
                val desc = TailcatManager.get().getRouteDescriptor(context)
                if (desc != "direct") desc else (routeHdr ?: "direct")
            }.getOrElse { routeHdr ?: "direct" }
            settingsMutationEpoch.incrementAndGet()
            _homeState.update {
                it.copy(
                    isLoading = false,
                    isOffline = false,
                    isStaleSnapshot = false,
                    isManualReconnecting = false,
                    reconnectErrorMessage = null,
                    routeLabel = resolvedRouteLabel
                )
            }
            launch { runCatching { refreshHomeFromHost() } }
            launch { runCatching { refreshActiveChat(force = true) } }
            scheduleOutboxRetrySweep(100L, ignoreBackoff = true)
            _reconnectFeedbackEvents.tryEmit(ReconnectFeedback(connected = true, detail = null))
        }
    }

    /**
     * Silently refreshes the active chat's tail window (on foreground resume, SSE reconnect,
     * or stale roster signal), merging newly arrived messages while preserving any older
     * paged history when overlapping. Never wipes displayed entries on network failure.
     */
    suspend fun refreshActiveChat(targetAgentId: String? = null, force: Boolean = false) {
        refreshActiveChatWithResult(targetAgentId = targetAgentId, force = force)
    }

    private suspend fun refreshActiveChatWithResult(
        targetAgentId: String? = null,
        force: Boolean = false
    ): Boolean {
        val agentId = targetAgentId?.takeIf { it.isNotBlank() } ?: activeAgentId ?: return true
        if (activeAgentId != agentId || !Storage.isPaired(context)) return true
        if (force) {
            openChatRetryJob?.cancel()
            activeChatRefreshJob?.cancel()
            api.cancelInFlightTranscriptCalls()
        }
        var succeeded = false
        val job = scope.launch(Dispatchers.IO) {
            activeChatRefreshMutex.withLock {
                if (activeAgentId != agentId || !Storage.isPaired(context)) {
                    succeeded = true
                    return@withLock
                }
                val now = System.currentTimeMillis()
                if (!force && lastActiveChatRefreshAgentId == agentId && (now - lastActiveChatRefreshAtMs) < 400L) {
                    succeeded = true
                    return@withLock
                }
                val agent = _homeState.value.agents.find { it.id == agentId }
                val expectsHistory = agent != null && (
                    !agent.lastMessagePreview.isNullOrBlank() ||
                        !agent.lastMessageId.isNullOrBlank() ||
                        !agent.newestEntryId.isNullOrBlank() ||
                        agent.lastEntry != null
                    )
                val fetchStartRevision = transcriptRevision.get()
                var lastPrimaryErr: Throwable? = null
                var primaryUnsupported = isTranscriptMethodKnownUnsupported(currentHostId, "getAgentTranscriptWindow")
                var window = if (primaryUnsupported) {
                    null
                } else {
                    runCatching { api.getAgentTranscriptWindow(agentId, limit = 80) }
                        .onFailure { err ->
                            lastPrimaryErr = err
                            if (isUnsupportedTranscriptRpc(err)) {
                                primaryUnsupported = true
                                markTranscriptMethodUnsupported(currentHostId, "getAgentTranscriptWindow")
                            }
                            android.util.Log.w("ChatRepository", "refreshActiveChat getAgentTranscriptWindow failed for $agentId: ${err.message}")
                        }
                        .getOrNull()
                }
                if (shouldFallbackTranscriptRpc(lastPrimaryErr, window, expectsHistory, primaryUnsupported)) {
                    val fallbackCalls = listOf<Pair<String, suspend () -> TranscriptWindowResponse>>(
                        "openAgentWindowed" to { api.openAgentWindowed(agentId, limit = 80) },
                        "getAgentTranscriptTail" to { api.getAgentTranscriptTail(agentId, limit = 80) },
                        "getAgentTranscript" to { api.getAgentTranscript(agentId) }
                    )
                    for ((label, call) in fallbackCalls) {
                        if (label != "getAgentTranscript" && isTranscriptMethodKnownUnsupported(currentHostId, label)) {
                            continue
                        }
                        var callErr: Throwable? = null
                        var callUnsupported = false
                        val alt = runCatching { call() }
                            .onFailure { err ->
                                callErr = err
                                if (label != "getAgentTranscript" && isUnsupportedTranscriptRpc(err)) {
                                    callUnsupported = true
                                    markTranscriptMethodUnsupported(currentHostId, label)
                                }
                                android.util.Log.w("ChatRepository", "refreshActiveChat $label failed for $agentId: ${err.message}")
                            }
                            .getOrNull()
                        if (alt != null && (window == null || alt.entries.isNotEmpty())) {
                            window = alt
                            if (alt.entries.isNotEmpty()) break
                        } else if (callErr != null && !callUnsupported) {
                            break
                        }
                    }
                }
                val resolvedWindow = window ?: return@withLock
                var windowEntries = resolvedWindow.entries
                var nextBeforeSeq = resolvedWindow.nextBeforeSeq
                var threadCounts = resolvedWindow.threadCounts

                var backfillAttempts = 0
                while (nextBeforeSeq != null && backfillAttempts < 3) {
                    val visibleCount = TranscriptNormalizer.normalizeTranscript(windowEntries, threadCounts = threadCounts)
                        .count { it !is NormalizedChatItem.ToolGroup || TranscriptNormalizer.extractCuaScreenshots(it).isNotEmpty() }
                    if (visibleCount > 0) break
                    val older = if (isTranscriptMethodKnownUnsupported(currentHostId, "getAgentTranscriptWindow")) {
                        runCatching { api.getAgentTranscriptTail(agentId, beforeSeq = nextBeforeSeq, limit = 80) }.getOrNull()
                    } else {
                        runCatching { api.getAgentTranscriptWindow(agentId, beforeSeq = nextBeforeSeq, limit = 80) }
                            .onFailure { err ->
                                if (isUnsupportedTranscriptRpc(err)) {
                                    markTranscriptMethodUnsupported(currentHostId, "getAgentTranscriptWindow")
                                }
                            }
                            .getOrElse { runCatching { api.getAgentTranscriptTail(agentId, beforeSeq = nextBeforeSeq, limit = 80) }.getOrNull() }
                    } ?: break
                    if (older.entries.isEmpty()) break
                    val seenIds = windowEntries.map { it.id }.toHashSet()
                    windowEntries = older.entries.filter { it.id !in seenIds } + windowEntries
                    nextBeforeSeq = older.nextBeforeSeq
                    if (older.threadCounts.isNotEmpty()) {
                        threadCounts = threadCounts + older.threadCounts
                    }
                    backfillAttempts++
                }

                if (activeAgentId != agentId) {
                    succeeded = true
                    return@withLock
                }
                applyFetchedWindowToActiveChat(
                    agentId = agentId,
                    windowEntries = windowEntries,
                    nextBeforeSeq = nextBeforeSeq,
                    threadCounts = threadCounts,
                    fetchStartRevision = fetchStartRevision,
                    markRead = true
                )
                succeeded = true
            }
        }
        activeChatRefreshJob = job
        try {
            job.join()
        } catch (e: CancellationException) {
            job.cancel()
            throw e
        }
        return succeeded
    }

    private suspend fun applyFetchedWindowToActiveChat(
        agentId: String,
        windowEntries: List<TranscriptEntry>,
        nextBeforeSeq: Long?,
        threadCounts: Map<String, Int>,
        fetchStartRevision: Long,
        markRead: Boolean
    ) {
        if (activeAgentId != agentId) return
        val agent = _homeState.value.agents.find { it.id == agentId }
        val currentState = _chatState.value
        val outboxRows = runCatching { db.outboxDao().getOutboxForAgent(currentHostId, agentId) }.getOrDefault(emptyList())
        val initialLocalStatus = computeOptimisticLocalStatus(_homeState.value.isOffline, eventStream.connectionState.value)
        val existingIds: Set<String>
        val merged: List<TranscriptEntry>
        val mergedNextBeforeSeq: Long?
        val applyRev: Long
        val matchedOutboxToDelete: List<String>
        synchronized(pendingEntriesLock) {
            val baseSnapshot = if (pendingTranscriptMap.isNotEmpty()) {
                pendingTranscriptMap.values.toList()
            } else if (currentState.agentId == agentId) {
                currentState.entries
            } else {
                emptyList()
            }
            val existingSnapshot = includePendingOptimisticLocked(agentId, baseSnapshot)
            existingIds = existingSnapshot.map { it.id }.toHashSet()
            val entryRevs = entryRevisionsByAgent[agentId]?.toMap().orEmpty()
            val removedRevs = removedRevisionsByAgent[agentId]?.toMap().orEmpty()
            val existingCursorAuthoritative = currentState.agentId == agentId &&
                currentState.hasLoadedServerWindow &&
                currentState.nextBeforeSeq == null
            val (mergedWindow, resolvedNextBefore) = mergeRefreshedTranscriptWindow(
                existingEntries = existingSnapshot,
                freshWindowEntries = windowEntries,
                existingNextBeforeSeq = if (currentState.agentId == agentId) currentState.nextBeforeSeq else null,
                freshNextBeforeSeq = nextBeforeSeq,
                fetchStartRevision = fetchStartRevision,
                entryRevisions = entryRevs,
                removedRevisions = removedRevs,
                inFlightNonces = inFlightSendNonces.toSet(),
                existingCursorAuthoritative = existingCursorAuthoritative
            )
            val (withOutbox, resolvedIdsToDelete) = mergeOutboxItemsInMemory(mergedWindow, outboxRows, initialLocalStatus)
            matchedOutboxToDelete = resolvedIdsToDelete
            val finalMerged = includePendingOptimisticLocked(agentId, withOutbox)
            prunePendingOptimisticLocked(agentId, finalMerged)
            merged = finalMerged
            mergedNextBeforeSeq = resolvedNextBefore
            pendingTranscriptMap.clear()
            merged.forEach { pendingTranscriptMap[it.id] = it }
            applyRev = transcriptRevision.incrementAndGet()
            pendingTranscriptDirty = false
        }
        if (matchedOutboxToDelete.isNotEmpty()) {
            scope.launch(Dispatchers.IO) {
                matchedOutboxToDelete.forEach { runCatching { db.outboxDao().deleteItem(it) } }
            }
        }
        val mergedThreadCounts = if (currentState.agentId == agentId && currentState.threadCounts.isNotEmpty()) {
            currentState.threadCounts + threadCounts
        } else {
            threadCounts
        }
        val tail = merged.filterNot { it.id.startsWith("local-") }.takeLast(80)
        val hadNewEntries = merged.any { it.id !in existingIds }
        val normalizedMerged = TranscriptNormalizer.normalizeTranscript(merged, threadCounts = mergedThreadCounts)
        agentThreadCountsCache[agentId] = mergedThreadCounts
        cacheTranscriptTail(agentId, tail, mergedThreadCounts, if (merged == tail) normalizedMerged else null)

        val shouldApplyState = synchronized(pendingEntriesLock) {
            if (activeAgentId != agentId || applyRev < latestAppliedChatStateRevision) {
                false
            } else {
                latestAppliedChatStateRevision = applyRev
                true
            }
        }
        if (shouldApplyState) {
            _chatState.update { cur ->
                if (cur.agentId != agentId) return@update cur
                val reachesBoundary = TranscriptNormalizer.windowReachesBoundary(
                    merged,
                    mergedNextBeforeSeq,
                    cur.initialLastViewedAt
                )
                val unchanged = cur.entries == merged &&
                    cur.threadCounts == mergedThreadCounts &&
                    cur.nextBeforeSeq == mergedNextBeforeSeq &&
                    cur.windowReachesBoundary == reachesBoundary &&
                    cur.hasLoadedServerWindow
                if (unchanged) {
                    cur
                } else {
                    cur.copy(
                        entries = merged,
                        normalizedItems = normalizedMerged,
                        nextBeforeSeq = mergedNextBeforeSeq,
                        threadCounts = mergedThreadCounts,
                        windowReachesBoundary = reachesBoundary,
                        isLoadingInitial = false,
                        hasLoadedServerWindow = true,
                        olderLoadError = if (mergedNextBeforeSeq != cur.nextBeforeSeq) null else cur.olderLoadError
                    )
                }
            }
        }
        val shouldReflush = synchronized(pendingEntriesLock) { pendingTranscriptDirty && activeAgentId == agentId }
        if (shouldReflush) {
            scheduleCoalesceFlush(agentId)
        }
        persistTranscriptTail(agentId, tail)

        if (markRead) {
            val latestServerEntryId = windowEntries.lastOrNull()?.id
            val latestEntryTs = windowEntries.maxOfOrNull { it.effectiveTimestampMs } ?: 0L
            val settledWatermark = maxOf(System.currentTimeMillis(), latestEntryTs, localReadWatermarks[agentId] ?: 0L)
            if (agentId !in explicitlyUnreadAgents) {
                localReadWatermarks[agentId] = settledWatermark
                savePersistedChatPosition(
                    agentId = agentId,
                    lastReadEntryId = latestServerEntryId,
                    unreadCount = 0
                )
                runCatching { api.markAgentViewed(agentId) }
                runCatching { api.markAgentRead(agentId) }
                _homeState.update { st ->
                    st.copy(
                        agents = st.agents.map {
                            if (it.id == agentId) {
                                it.copy(
                                    hasUnread = false,
                                    unreadCount = 0,
                                    lastViewedAt = maxOf(it.lastViewedAt, settledWatermark)
                                )
                            } else it
                        }
                    )
                }
                scheduleHomeSnapshotSave()
            }
            lastActiveChatRefreshAgentId = agentId
            lastActiveChatRefreshAtMs = System.currentTimeMillis()
            if (hadNewEntries && agent?.isRunning != true) {
                inMemoryDismissedKeys.remove(agentId)
                loadSuggestions(agentId, isPrefetch = true)
            }
        }
    }

    fun dismissSuggestions(agentId: String, stateKey: String? = null) {
        val resolvedKey = stateKey ?: "${if (_chatState.value.agentId == agentId) _chatState.value.entries.lastOrNull()?.id.orEmpty() else ""}|"
        inMemoryDismissedKeys[agentId] = resolvedKey
        _chatState.update {
            if (it.agentId == agentId) it.copy(suggestionsDismissed = true) else it
        }
    }

    private fun isSuggestionsDismissed(agentId: String, stateKey: String? = null): Boolean {
        val dismissedKey = inMemoryDismissedKeys[agentId] ?: return false
        val currentKey = stateKey ?: "${if (_chatState.value.agentId == agentId) _chatState.value.entries.lastOrNull()?.id.orEmpty() else ""}|"
        return dismissedKey == currentKey
    }

    fun clearSuggestionsDismissed(agentId: String) {
        inMemoryDismissedKeys.remove(agentId)
        Storage.setLongPref(context, "suggestions_dismissed_${currentHostId}_$agentId", 0L)
        _chatState.update {
            if (it.agentId == agentId) it.copy(suggestionsDismissed = false) else it
        }
    }

    // ---- Attachments helper ----

    suspend fun uploadUriAttachment(
        agentId: String,
        uri: Uri,
        stagedFile: File? = null,
        uploadId: String = UUID.randomUUID().toString(),
        onProgress: (Float) -> Unit
    ): Triple<String, String, Long> = withContext(Dispatchers.IO) {
        validateExternalAttachmentUri(context, uri)
        val cr = context.contentResolver
        var displayName = "attachment.bin"
        var size = 0L
        var stagedTempFile: File? = null
        try {
            val reusableStaged = stagedFile?.takeIf { it.isFile && it.length() > 0L }
            if (uri.scheme.equals("file", ignoreCase = true)) {
                val file = uri.path?.let { File(it) }
                if (file != null && file.isFile) {
                    displayName = file.name.ifBlank { displayName }
                    size = file.length()
                }
            } else {
                runCatching {
                    cr.query(uri, null, null, null, null)?.use { c ->
                        if (c.moveToFirst()) {
                            val nameIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                            val sizeIdx = c.getColumnIndex(OpenableColumns.SIZE)
                            if (nameIdx >= 0) displayName = c.getString(nameIdx) ?: displayName
                            if (sizeIdx >= 0 && !c.isNull(sizeIdx)) size = c.getLong(sizeIdx)
                        }
                    }
                }
                if (reusableStaged != null) {
                    size = reusableStaged.length()
                } else {
                    if (size <= 0L) {
                        runCatching {
                            cr.openAssetFileDescriptor(uri, "r")?.use { afd ->
                                if (afd.length > 0) size = afd.length
                            }
                        }
                    }
                    if (size <= 0L) {
                        val temp = File.createTempFile("rokbot_upload_", ".tmp", context.cacheDir)
                        stagedTempFile = temp
                        size = readBoundedUriByteLength(context, uri, destFile = temp)
                    }
                }
            }
            validateUploadSize(size)
            val uploadFile = reusableStaged ?: stagedTempFile
            val committed = api.uploadAttachmentChunked(
                agentId = agentId,
                filename = displayName,
                totalSize = size,
                streamProvider = {
                    if (uploadFile != null) {
                        FileInputStream(uploadFile)
                    } else {
                        cr.openInputStream(uri) ?: InputStream.nullInputStream()
                    }
                },
                uploadId = uploadId,
                onProgress = onProgress
            )
            Triple(committed, displayName, size)
        } finally {
            runCatching { stagedTempFile?.delete() }
            runCatching { stagedFile?.delete() }
        }
    }

    // ---- Event Stream Consumption + 16-32ms Stream Coalescing ----

    private fun observeConnectionState() {
        scope.launch {
            var hadConnectedOnce = false
            var previousState = eventStream.connectionState.value
            eventStream.connectionState.collect { st ->
                val wasOffline = _homeState.value.isOffline
                val now = System.currentTimeMillis()
                val offlineNow = computeEffectiveOfflineState(
                    streamState = st,
                    nowMs = now,
                    lastForegroundResumeAtMs = lastForegroundResumeAtMs
                )
                val keepOffline = _homeState.value.isManualReconnecting || !_homeState.value.reconnectErrorMessage.isNullOrBlank()
                if (st != previousState || st == StreamConnectionState.CONNECTED || keepOffline) {
                    settingsMutationEpoch.incrementAndGet()
                }
                _homeState.update {
                    val keepOfflineCur = it.isManualReconnecting || !it.reconnectErrorMessage.isNullOrBlank()
                    if (st == StreamConnectionState.CONNECTED) {
                        it.copy(
                            connectionState = st,
                            isOffline = false,
                            isForegroundReconnecting = false,
                            isManualReconnecting = false,
                            reconnectErrorMessage = null
                        )
                    } else {
                        it.copy(
                            connectionState = st,
                            isOffline = offlineNow || keepOfflineCur
                        )
                    }
                }
                if (st == StreamConnectionState.CONNECTED) {
                    offlineGraceCheckJob?.cancel()
                    foregroundRetryRefreshJob?.cancel()
                    if (hadConnectedOnce && previousState != StreamConnectionState.CONNECTED) {
                        scope.launch {
                            launch { runCatching { refreshHomeFromHost() } }
                            launch { runCatching { refreshActiveChat() } }
                        }
                        scheduleOutboxRetrySweep(100L, ignoreBackoff = true)
                    } else if (wasOffline) {
                        scheduleOutboxRetrySweep(100L, ignoreBackoff = true)
                    }
                    hadConnectedOnce = true
                } else if ((st == StreamConnectionState.RECONNECTING || st == StreamConnectionState.DISCONNECTED) && !offlineNow) {
                    offlineGraceCheckJob?.cancel()
                    val remaining = (FOREGROUND_OFFLINE_GRACE_MS - (now - lastForegroundResumeAtMs)).coerceAtLeast(150L)
                    offlineGraceCheckJob = scope.launch {
                        delay(remaining)
                        val curState = eventStream.connectionState.value
                        if ((curState == StreamConnectionState.RECONNECTING || curState == StreamConnectionState.DISCONNECTED) &&
                            AppContextHolder.isForeground()
                        ) {
                            settingsMutationEpoch.incrementAndGet()
                            _homeState.update { it.copy(isOffline = true) }
                        }
                    }
                } else if (st == StreamConnectionState.PAUSED_BACKGROUND) {
                    offlineGraceCheckJob?.cancel()
                }
                previousState = st
            }
        }
        scope.launch {
            eventStream.diskPressure.collect { dp ->
                _homeState.update { it.copy(diskPressure = dp) }
            }
        }
    }

    private fun observeNotifications() {
        scope.launch {
            eventStream.notifications.collect { notif ->
                if (notif.type.equals("update", ignoreCase = true)) {
                    val pushObj = org.json.JSONObject().apply {
                        put("id", notif.id)
                        put("type", "update")
                        put("title", notif.title)
                        put("body", notif.body)
                        put("deepLink", notif.deepLink ?: "rokbot://settings/updates")
                    }
                    runCatching { AppUpdater.onUpdatePushReceived(context, pushObj) }
                }
                val lastReadAtMs = getLastNotificationReadAt(currentHostId)
                _homeState.update { st ->
                    val existingIds = st.notifications.mapNotNull { it.id.takeIf(String::isNotBlank) }.toSet()
                    val shouldCount = shouldCountUnreadNotification(notif, existingIds, lastReadAtMs)
                    val deduped = if (notif.id.isNotBlank()) {
                        listOf(notif) + st.notifications.filterNot { it.id == notif.id }
                    } else {
                        listOf(notif) + st.notifications
                    }
                    st.copy(
                        notifications = deduped.take(100),
                        unreadNotificationCount = if (shouldCount) st.unreadNotificationCount + 1 else st.unreadNotificationCount
                    )
                }
                if (shouldDeliverFallbackNotification(
                        type = notif.type,
                        agentId = notif.agentId,
                        isForeground = AppContextHolder.isForeground(),
                        viewingAgentId = AppContextHolder.getViewingAgentId()
                    )
                ) {
                    val devId = Storage.getDeviceId(context).orEmpty().ifBlank { "default" }
                    val payload = org.json.JSONObject().apply {
                        put("id", notif.id.ifBlank { "sse-${System.currentTimeMillis()}" })
                        put("type", notif.type)
                        put("agentId", notif.agentId)
                        put("title", notif.title)
                        put("body", notif.body)
                        put("deepLink", notif.deepLink ?: "rokbot-local://agent/${notif.agentId}")
                    }
                    runCatching { NotificationService.deliverIncoming(context, devId, payload, notif.id, false) }
                }
            }
        }
    }

    private fun observeEventStream() {
        scope.launch {
            eventStream.authExpired.collect {
                _authExpiredEvents.tryEmit(Unit)
            }
        }
        scope.launch {
            eventStream.events.collect { ev ->
                when (ev) {
                    is HostEvent.AppUpdateAvailable -> {
                        val plat = ev.platform.orEmpty()
                        if (plat.isBlank() || plat.equals("android", ignoreCase = true) || plat.equals("all", ignoreCase = true)) {
                            val pushObj = org.json.JSONObject().apply {
                                put("type", "update")
                                put("platform", plat.ifBlank { "android" })
                                ev.versionName?.let { put("versionName", it) }
                                ev.versionCode?.let { put("versionCode", it) }
                                ev.downloadUrl?.let { put("downloadUrl", it) }
                                ev.releaseNotes?.let { put("releaseNotes", it) }
                                ev.releaseNotesZh?.let { put("releaseNotesZh", it) }
                                ev.releaseNotesEn?.let { put("releaseNotesEn", it) }
                                put("deepLink", "rokbot://settings/updates")
                            }
                            runCatching { AppUpdater.onUpdatePushReceived(context, pushObj) }
                        }
                    }
                    is HostEvent.AgentsReplaced -> {
                        val readAgentsToClear = ArrayList<String>()
                        val cleaned = ev.agents.map {
                            val sanitized = sanitizeAgentReadState(
                                ag = it,
                                activeId = activeAgentId,
                                explicitUnread = explicitlyUnreadAgents,
                                watermarks = localReadWatermarks
                            )
                            if (!sanitized.hasUnread && sanitized.unreadCount == 0 && sanitized.id !in explicitlyUnreadAgents) {
                                readAgentsToClear.add(sanitized.id)
                            }
                            sanitized
                        }
                        if (readAgentsToClear.isNotEmpty()) {
                            ChatReadStateStore.updateBatch(context, currentHostId, readAgentsToClear) { _, pos ->
                                if (pos.unreadCount != 0) pos.copy(unreadCount = 0) else pos
                            }
                        }
                        _homeState.update { st ->
                            if (st.agents == cleaned && !st.isOffline && !st.isStaleSnapshot) st
                            else st.copy(agents = cleaned, isOffline = false, isStaleSnapshot = false)
                        }
                        scheduleHomeSnapshotSave()
                        runCatching { dev.rokbot.app.live.LiveActivityManager.onAgentsSnapshot(context, cleaned) }
                        val curActiveId = activeAgentId
                        if (!curActiveId.isNullOrBlank()) {
                            val activeAg = cleaned.find { it.id == curActiveId }
                            if (activeAg != null && isActiveChatTranscriptStale(activeAg, snapshotActiveEntries(curActiveId))) {
                                scheduleAgentUpsertedStaleRefresh(curActiveId)
                            }
                        }
                    }
                    is HostEvent.AgentUpserted -> {
                        val wasRunning = _homeState.value.agents.find { it.id == ev.agent.id }?.isRunning == true
                        val currentActiveId = activeAgentId
                        if (ev.agent.id == currentActiveId && ev.agent.id !in explicitlyUnreadAgents) {
                            val wm = maxOf(System.currentTimeMillis(), ev.agent.lastMessageAt ?: 0L, localReadWatermarks[ev.agent.id] ?: 0L)
                            localReadWatermarks[ev.agent.id] = wm
                            if (ev.agent.hasUnread || ev.agent.unreadCount > 0 || (ev.agent.lastMessageAt ?: 0L) > ev.agent.lastViewedAt) {
                                syncMarkReadToHost(ev.agent.id)
                            }
                        }
                        val sanitized = sanitizeAgentReadState(
                            ag = ev.agent,
                            activeId = currentActiveId,
                            explicitUnread = explicitlyUnreadAgents,
                            watermarks = localReadWatermarks
                        )
                        if (!sanitized.hasUnread && sanitized.unreadCount == 0 && sanitized.id !in explicitlyUnreadAgents) {
                            ChatReadStateStore.update(context, currentHostId, sanitized.id) { pos ->
                                if (pos.unreadCount != 0) pos.copy(unreadCount = 0) else pos
                            }
                        }
                        _homeState.update { st ->
                            val idx = st.agents.indexOfFirst { it.id == sanitized.id }
                            if (idx >= 0 && st.agents[idx] == sanitized && !st.isOffline) {
                                return@update st
                            }
                            val updated = if (idx >= 0) {
                                st.agents.toMutableList().apply { set(idx, sanitized) }
                            } else {
                                listOf(sanitized) + st.agents
                            }
                            st.copy(agents = updated, isOffline = false)
                        }
                        if (wasRunning && !sanitized.isRunning && currentActiveId == sanitized.id) {
                            clearSuggestionsDismissed(sanitized.id)
                        }
                        if (currentActiveId == sanitized.id && isActiveChatTranscriptStale(sanitized, snapshotActiveEntries(sanitized.id))) {
                            scheduleAgentUpsertedStaleRefresh(sanitized.id)
                        } else if (
                            currentActiveId != sanitized.id &&
                            (sanitized.hasUnread || sanitized.unreadCount > 0 || (sanitized.lastMessageAt ?: 0L) > 0L) &&
                            isActiveChatTranscriptStale(sanitized, agentTranscriptCache[sanitized.id].orEmpty())
                        ) {
                            prefetchAgentTailReadOnlyIfStale(sanitized)
                        }
                        scheduleHomeSnapshotSave()
                        runCatching { dev.rokbot.app.live.LiveActivityManager.onAgentUpserted(context, sanitized) }
                    }
                    is HostEvent.AgentDeleted -> {
                        explicitlyUnreadAgents.remove(ev.id)
                        localReadWatermarks.remove(ev.id)
                        purgeAgentLocalState(ev.id)
                        runCatching { dev.rokbot.app.live.LiveActivityManager.onAgentDeleted(context, ev.id) }
                        _deletedAgentEvents.tryEmit(ev.id)
                    }
                    is HostEvent.TranscriptAppended -> {
                        if (ev.entry.role == "user" && !ev.entry.content.isNullOrBlank()) {
                            val userText = ev.entry.content
                            dev.rokbot.app.live.TaskDescriptionFormatter.summarizeUserPromptForTask(userText, 44)?.let { hint ->
                                lastUserTaskHints[ev.agentId] = hint
                            }
                            runCatching { dev.rokbot.app.live.LiveActivityManager.onUserTaskHint(ev.agentId, userText) }
                        }
                        if (activeAgentId == ev.agentId) {
                            applyEntryToActiveTranscript(ev.entry, coalesce = false)
                            if (!ev.entry.id.startsWith("local-") && ev.entry.role != "user") {
                                inMemoryDismissedKeys.remove(ev.agentId)
                                _chatState.update {
                                    if (it.agentId == ev.agentId && it.suggestionsDismissed) {
                                        it.copy(suggestionsDismissed = false)
                                    } else it
                                }
                            }
                            if (!ev.entry.id.startsWith("local-") && ev.agentId !in explicitlyUnreadAgents) {
                                val isUnreadTrigger = isUnreadTriggeringTranscriptEntry(ev.entry)
                                val wm = maxOf(System.currentTimeMillis(), ev.entry.effectiveTimestampMs, localReadWatermarks[ev.agentId] ?: 0L)
                                localReadWatermarks[ev.agentId] = wm
                                val existingAgent = _homeState.value.agents.find { it.id == ev.agentId }
                                val hadUnread = existingAgent?.hasUnread == true || (existingAgent?.unreadCount ?: 0) > 0
                                if (hadUnread) {
                                    savePersistedChatPosition(ev.agentId, lastReadEntryId = ev.entry.id, unreadCount = 0)
                                    _homeState.update { st ->
                                        st.copy(
                                            agents = st.agents.map { ag ->
                                                if (ag.id == ev.agentId && (ag.hasUnread || ag.unreadCount > 0)) {
                                                    ag.copy(hasUnread = false, unreadCount = 0, lastViewedAt = maxOf(ag.lastViewedAt, wm))
                                                } else ag
                                            }
                                        )
                                    }
                                }
                                if (hadUnread || isUnreadTrigger) {
                                    syncMarkReadToHost(ev.agentId)
                                }
                            }
                        } else if (!ev.entry.id.startsWith("local-")) {
                            val existingTail = synchronized(pendingEntriesLock) {
                                removePendingOptimisticMatchingLocked(ev.agentId, ev.entry)
                                agentTranscriptCache[ev.agentId].orEmpty()
                            }
                            val existingTailIds = existingTail.mapTo(HashSet(existingTail.size)) { it.id }
                            val updatedTail = upsertCachedTranscriptEntry(
                                existing = existingTail,
                                entry = ev.entry,
                                maxEntries = 80
                            )
                            agentTranscriptCache[ev.agentId] = updatedTail
                            agentNormalizedCache.remove(ev.agentId)
                            scheduleBackgroundTailPersist(ev.agentId, updatedTail)
                            val currentAgent = _homeState.value.agents.find { it.id == ev.agentId }
                            val watermark = localReadWatermarks[ev.agentId] ?: 0L
                            if (shouldMarkBackgroundTranscriptEntryUnread(ev.entry, existingTailIds, currentAgent, watermark)) {
                                val updatedPos = ChatReadStateStore.update(context, currentHostId, ev.agentId) { pos ->
                                    pos.copy(unreadCount = pos.unreadCount + 1)
                                }
                                _homeState.update { st ->
                                    st.copy(
                                        agents = st.agents.map { ag ->
                                            if (ag.id == ev.agentId) {
                                                ag.copy(
                                                    hasUnread = true,
                                                    unreadCount = maxOf(ag.unreadCount, updatedPos.unreadCount),
                                                    lastMessageAt = maxOf(ag.lastMessageAt ?: 0L, ev.entry.effectiveTimestampMs).takeIf { it > 0L } ?: ag.lastMessageAt,
                                                    lastMessageId = ev.entry.id.ifBlank { ag.lastMessageId }
                                                )
                                            } else ag
                                        }
                                    )
                                }
                            }
                        }
                    }
                    is HostEvent.TranscriptUpdated -> {
                        if (activeAgentId == ev.agentId) {
                            val stillStreaming = ev.entry.isStreaming == true || ev.entry.streaming == true
                            applyEntryToActiveTranscript(ev.entry, coalesce = stillStreaming)
                        } else if (!ev.entry.id.startsWith("local-")) {
                            val existingTail = synchronized(pendingEntriesLock) {
                                removePendingOptimisticMatchingLocked(ev.agentId, ev.entry)
                                agentTranscriptCache[ev.agentId].orEmpty()
                            }
                            val updatedTail = upsertCachedTranscriptEntry(
                                existing = existingTail,
                                entry = ev.entry,
                                maxEntries = 80
                            )
                            agentTranscriptCache[ev.agentId] = updatedTail
                            agentNormalizedCache.remove(ev.agentId)
                            scheduleBackgroundTailPersist(ev.agentId, updatedTail)
                        }
                    }
                    is HostEvent.ReasoningDelta -> {
                        // Reasoning deltas are kept hidden from chat UI.
                    }
                    is HostEvent.TranscriptSnapshot -> {
                        val snapshotTail = ev.entries.takeLast(80)
                        agentTranscriptCache[ev.agentId] = snapshotTail
                        agentNormalizedCache.remove(ev.agentId)
                        scope.launch { persistTranscriptTail(ev.agentId, snapshotTail) }
                        if (activeAgentId == ev.agentId) {
                            val outboxRows = runCatching { db.outboxDao().getOutboxForAgent(currentHostId, ev.agentId) }.getOrDefault(emptyList())
                            val initialLocalStatus = computeOptimisticLocalStatus(_homeState.value.isOffline, eventStream.connectionState.value)
                            val curSnap = _chatState.value
                            val merged: List<TranscriptEntry>
                            val resolvedSnapshotNextBefore: Long?
                            val applyRev: Long
                            val matchedOutboxToDelete: List<String>
                            synchronized(pendingEntriesLock) {
                                val existingSnapshot = includePendingOptimisticLocked(ev.agentId, pendingTranscriptMap.values.toList())
                                val entryRevs = entryRevisionsByAgent[ev.agentId]?.toMap().orEmpty()
                                val removedRevs = removedRevisionsByAgent[ev.agentId]?.toMap().orEmpty()
                                val existingCursor = if (curSnap.agentId == ev.agentId) curSnap.nextBeforeSeq else null
                                val existingAuth = curSnap.agentId == ev.agentId && curSnap.hasLoadedServerWindow && existingCursor == null
                                val (mergedWindow, mergedNext) = mergeRefreshedTranscriptWindow(
                                    existingEntries = existingSnapshot,
                                    freshWindowEntries = ev.entries,
                                    existingNextBeforeSeq = existingCursor,
                                    freshNextBeforeSeq = ev.nextBeforeSeq,
                                    fetchStartRevision = transcriptRevision.get(),
                                    entryRevisions = entryRevs,
                                    removedRevisions = removedRevs,
                                    inFlightNonces = inFlightSendNonces.toSet(),
                                    existingCursorAuthoritative = existingAuth
                                )
                                resolvedSnapshotNextBefore = if (ev.entries.isEmpty()) {
                                    null
                                } else {
                                    mergedNext
                                }
                                val (withOutbox, resolvedIdsToDelete) = mergeOutboxItemsInMemory(mergedWindow, outboxRows, initialLocalStatus)
                                matchedOutboxToDelete = resolvedIdsToDelete
                                val finalMerged = includePendingOptimisticLocked(ev.agentId, withOutbox)
                                prunePendingOptimisticLocked(ev.agentId, finalMerged)
                                merged = finalMerged
                                pendingTranscriptMap.clear()
                                merged.forEach { pendingTranscriptMap[it.id] = it }
                                applyRev = transcriptRevision.incrementAndGet()
                                pendingTranscriptDirty = false
                            }
                            if (matchedOutboxToDelete.isNotEmpty()) {
                                scope.launch(Dispatchers.IO) {
                                    matchedOutboxToDelete.forEach { runCatching { db.outboxDao().deleteItem(it) } }
                                }
                            }
                            val normalizedSnapshot = TranscriptNormalizer.normalizeTranscript(merged, threadCounts = _chatState.value.threadCounts)
                            val shouldApply = synchronized(pendingEntriesLock) {
                                if (activeAgentId != ev.agentId || applyRev < latestAppliedChatStateRevision) {
                                    false
                                } else {
                                    latestAppliedChatStateRevision = applyRev
                                    true
                                }
                            }
                            if (shouldApply) {
                                _chatState.update {
                                    if (it.agentId != ev.agentId) it
                                    else {
                                        val nextBoundary = TranscriptNormalizer.windowReachesBoundary(
                                            merged,
                                            resolvedSnapshotNextBefore,
                                            it.initialLastViewedAt
                                        )
                                        it.copy(
                                            entries = merged,
                                            normalizedItems = normalizedSnapshot,
                                            nextBeforeSeq = resolvedSnapshotNextBefore,
                                            windowReachesBoundary = nextBoundary,
                                            olderLoadError = if (ev.entries.isEmpty()) null else it.olderLoadError
                                        )
                                    }
                                }
                            }
                        }
                    }
                    is HostEvent.TranscriptRemoved -> {
                        if (activeAgentId == ev.agentId) {
                            removeEntriesLocally(ev.entryIds)
                        } else {
                            val existing = agentTranscriptCache[ev.agentId]
                            if (!existing.isNullOrEmpty()) {
                                val next = removeCachedTranscriptEntries(existing, ev.entryIds)
                                agentTranscriptCache[ev.agentId] = next
                                agentNormalizedCache.remove(ev.agentId)
                                scheduleBackgroundTailPersist(ev.agentId, next)
                            }
                        }
                    }
                    is HostEvent.HostSettingsChanged -> {
                        if (ev.fullSettings != null) {
                            val reconciled = reconcileHostSettingsNotifications(ev.fullSettings, localNotificationOverride(currentHostId))
                            Storage.setStringPref(context, "streaming_replies", if (reconciled.streamingReplies) "1" else "0")
                            settingsMutationEpoch.incrementAndGet()
                            _homeState.update { it.copy(hostSettings = reconciled, streamingReplies = reconciled.streamingReplies) }
                            scheduleHomeSnapshotSave()
                        } else {
                            scope.launch {
                                runCatching { api.getHostSettings() }.getOrNull()?.let { s ->
                                    val reconciled = reconcileHostSettingsNotifications(s, localNotificationOverride(currentHostId))
                                    Storage.setStringPref(context, "streaming_replies", if (reconciled.streamingReplies) "1" else "0")
                                    settingsMutationEpoch.incrementAndGet()
                                    _homeState.update { it.copy(hostSettings = reconciled, streamingReplies = reconciled.streamingReplies) }
                                    scheduleHomeSnapshotSave()
                                }
                            }
                        }
                    }
                    is HostEvent.TaskProgressUpdated -> {
                        _homeState.update { st ->
                            val idx = st.agents.indexOfFirst { it.id == ev.agentId }
                            if (idx < 0 || st.agents[idx].activeProgress == ev.progress) {
                                return@update st
                            }
                            val updated = st.agents.toMutableList().apply {
                                set(idx, st.agents[idx].copy(activeProgress = ev.progress))
                            }
                            st.copy(agents = updated)
                        }
                        runCatching { dev.rokbot.app.live.LiveActivityManager.onTaskProgress(context, ev.agentId, ev.progress) }
                        scheduleHomeSnapshotSave()
                    }
                    is HostEvent.ModelConfigChanged -> {
                        scope.launch { refreshModelSummary() }
                    }
                    is HostEvent.ActivityInboxChanged -> {
                        scope.launch { refreshActivityInbox() }
                    }
                    is HostEvent.VoiceCallNudge -> {
                        _homeState.update { st ->
                            st.copy(
                                voiceCallNudges = st.voiceCallNudges + (
                                    ev.agentId to VoiceCallNudgeEvent(
                                        agentId = ev.agentId,
                                        callId = ev.callId,
                                        reason = ev.reason,
                                        label = ev.label
                                    )
                                )
                            )
                        }
                    }
                    is HostEvent.IncomingVoiceCall -> {
                        when (ev.action) {
                            "ringing" -> {
                                _activeIncomingCall.value = IncomingVoiceCallEvent(
                                    callId = ev.callId,
                                    agentId = ev.agentId,
                                    agentName = ev.agentName,
                                    agentTitle = ev.agentTitle,
                                    avatarColor = ev.avatarColor,
                                    avatarShape = ev.avatarShape,
                                    avatarStyle = ev.avatarStyle,
                                    avatarUrl = ev.avatarUrl,
                                    reason = ev.reason,
                                    openingLine = ev.openingLine,
                                    urgent = ev.urgent,
                                    createdAtMs = ev.createdAtMs,
                                    expiresAtMs = ev.expiresAtMs
                                )
                            }
                            "accepted", "declined", "missed", "cancelled" -> {
                                dismissIncomingCall(ev.callId)
                            }
                        }
                    }
                    is HostEvent.InvalidateChannel -> {
                        when (ev.channel) {
                            "tray" -> scope.launch { refreshTrays() }
                            "main-agent" -> scope.launch {
                                val nextMain = runCatching { api.getMainAgentId() }.getOrNull()
                                _homeState.update { it.copy(mainAgentId = nextMain) }
                            }
                        }
                    }
                    else -> Unit
                }
            }
        }
    }

    private fun recordEntryRevisionLocked(agentId: String, entryId: String): Long {
        val rev = transcriptRevision.incrementAndGet()
        if (agentId.isNotBlank() && entryId.isNotBlank()) {
            val map = entryRevisionsByAgent.getOrPut(agentId) { HashMap() }
            map[entryId] = rev
            if (map.size > 512) {
                val oldestKey = map.entries.minByOrNull { it.value }?.key
                if (oldestKey != null) map.remove(oldestKey)
            }
            removedRevisionsByAgent[agentId]?.remove(entryId)
        }
        return rev
    }

    private fun recordRemovedRevisionsLocked(agentId: String, entryIds: Collection<String>): Long {
        val rev = transcriptRevision.incrementAndGet()
        if (agentId.isNotBlank() && entryIds.isNotEmpty()) {
            val map = removedRevisionsByAgent.getOrPut(agentId) { LinkedHashMap() }
            for (id in entryIds) {
                if (id.isBlank()) continue
                map.remove(id)
                map[id] = rev
                while (map.size > 256) {
                    val oldest = map.entries.firstOrNull()?.key ?: break
                    map.remove(oldest)
                }
                entryRevisionsByAgent[agentId]?.remove(id)
            }
        }
        return rev
    }

    private fun clearAgentRevisionsLocked(agentId: String) {
        entryRevisionsByAgent.remove(agentId)
        removedRevisionsByAgent.remove(agentId)
    }

    private fun clearAllRevisionsLocked() {
        entryRevisionsByAgent.clear()
        removedRevisionsByAgent.clear()
        latestAppliedChatStateRevision = 0L
        pendingTranscriptDirty = false
    }

    private fun stashActiveOptimisticLocked(agentId: String?) {
        if (agentId.isNullOrBlank()) return
        val locals = pendingTranscriptMap.values.filter { isUserOptimisticEntryId(it.id) }
        if (locals.isEmpty()) return
        val table = pendingOptimisticByAgent.getOrPut(agentId) { LinkedHashMap() }
        locals.forEach { table[it.id] = it }
    }

    private fun prunePendingOptimisticLocked(agentId: String, serverEntries: List<TranscriptEntry>) {
        val table = pendingOptimisticByAgent[agentId] ?: return
        val servers = serverEntries.filterNot { it.id.startsWith("local-") }
        if (servers.isEmpty()) return
        val iterator = table.entries.iterator()
        while (iterator.hasNext()) {
            val local = iterator.next().value
            if (servers.any { shouldReconcileOptimisticEntry(local, it) }) {
                iterator.remove()
            }
        }
        if (table.isEmpty()) pendingOptimisticByAgent.remove(agentId)
    }

    private fun includePendingOptimisticLocked(agentId: String, entries: List<TranscriptEntry>): List<TranscriptEntry> {
        prunePendingOptimisticLocked(agentId, entries)
        val table = pendingOptimisticByAgent[agentId]
        if (table.isNullOrEmpty()) return entries
        val merged = LinkedHashMap<String, TranscriptEntry>()
        entries.forEach { merged[it.id] = it }
        for ((id, entry) in table) {
            if (id !in merged) merged[id] = entry
        }
        return sortTranscriptEntries(merged.values)
    }

    private fun snapshotActiveEntries(agentId: String): List<TranscriptEntry> {
        synchronized(pendingEntriesLock) {
            if (activeAgentId == agentId && pendingTranscriptMap.isNotEmpty()) {
                return pendingTranscriptMap.values.toList()
            }
        }
        return _chatState.value.let { if (it.agentId == agentId) it.entries else emptyList() }
    }

    private fun scheduleAgentUpsertedStaleRefresh(agentId: String) {
        agentUpsertedStaleRefreshJob?.cancel()
        val expectedEpoch = sessionEpoch.get()
        agentUpsertedStaleRefreshJob = scope.launch(Dispatchers.IO) {
            delay(250L)
            if (expectedEpoch != sessionEpoch.get() || activeAgentId != agentId || !Storage.isPaired(context)) return@launch
            val latestAgent = _homeState.value.agents.find { it.id == agentId } ?: return@launch
            if (isActiveChatTranscriptStale(latestAgent, snapshotActiveEntries(agentId))) {
                refreshActiveChat(agentId)
            }
        }
    }

    private fun applyEntryToActiveTranscript(entry: TranscriptEntry, coalesce: Boolean) {
        val agentId = activeAgentId ?: return
        synchronized(pendingEntriesLock) {
            // Reconcile optimistic voice-call receipt by callId
            val incomingCallId = entry.call?.callId?.takeIf { it.isNotBlank() }
            if (incomingCallId != null) {
                val localCallKeys = pendingTranscriptMap.entries
                    .filter { it.key.startsWith("local-vcall-") && (it.value.call?.callId == incomingCallId || it.value.clientNonce == incomingCallId) }
                    .map { it.key }
                localCallKeys.forEach { pendingTranscriptMap.remove(it) }
            }
            // Reconcile optimistic send by exact clientNonce/kind match
            val nonce = entry.clientNonce
            if (!nonce.isNullOrBlank()) {
                val localKeys = pendingTranscriptMap.values
                    .filter { isUserOptimisticEntryId(it.id) && shouldReconcileOptimisticEntry(it, entry) }
                    .map { it.id }
                localKeys.forEach { pendingTranscriptMap.remove(it) }
                removePendingOptimisticMatchingLocked(agentId, entry)
                scope.launch {
                    val outbox = db.outboxDao().getOutboxForAgent(currentHostId, agentId)
                    outbox.filter { shouldReconcileOutboxItem(it, entry) }.forEach { db.outboxDao().deleteItem(it.id) }
                }
            }
            pendingTranscriptMap[entry.id] = entry
            recordEntryRevisionLocked(agentId, entry.id)
            if (coalesce) {
                pendingTranscriptDirty = true
            }
        }
        if (coalesce) {
            scheduleCoalesceFlush(agentId)
        } else {
            flushTranscriptState(agentId)
        }
    }

    private fun scheduleCoalesceFlush(agentId: String) {
        if (coalesceFlushJob?.isActive == true) return
        val intervalMs = streamFlushPacer.currentIntervalMs
        coalesceFlushJob = scope.launch {
            delay(intervalMs)
            flushTranscriptState(agentId)
        }
    }

    private fun flushTranscriptState(agentId: String) {
        if (activeAgentId != agentId) return
        val startNs = System.nanoTime()
        val snapshotRev: Long
        val list: List<TranscriptEntry>
        synchronized(pendingEntriesLock) {
            snapshotRev = transcriptRevision.get()
            list = sortTranscriptEntries(pendingTranscriptMap.values)
            pendingTranscriptDirty = false
        }
        val currentSession = _chatState.value
        val counts = currentSession.threadCounts
        val rawNormalized = TranscriptNormalizer.normalizeTranscript(list, threadCounts = counts)
        val previousNormalized = if (currentSession.agentId == agentId) currentSession.normalizedItems else emptyList()
        val normalized = TranscriptNormalizer.reuseUnchangedItems(previousNormalized, rawNormalized)
        val tail = list.filterNot { it.id.startsWith("local-") }.takeLast(80)
        val hasStreamingTail = tail.any { it.isStreaming == true || it.streaming == true }
        val reusableNormalized = if (tail.size == list.size) normalized else null
        val shouldApply = synchronized(pendingEntriesLock) {
            if (activeAgentId != agentId || snapshotRev < latestAppliedChatStateRevision) {
                false
            } else {
                latestAppliedChatStateRevision = snapshotRev
                true
            }
        }
        if (shouldApply) {
            cacheTranscriptTail(
                agentId = agentId,
                tail = tail,
                threadCounts = counts,
                normalized = reusableNormalized,
                skipNormalize = hasStreamingTail && reusableNormalized == null
            )
            if (hasStreamingTail) {
                scheduleTailPersist(agentId, tail)
            }
            _chatState.update {
                if (it.agentId != agentId) it
                else it.copy(
                    entries = list,
                    normalizedItems = normalized
                )
            }
        }
        val elapsedMs = (System.nanoTime() - startNs) / 1_000_000L
        streamFlushPacer.recordFlushDuration(elapsedMs)
        val needsReflush = synchronized(pendingEntriesLock) { pendingTranscriptDirty && activeAgentId == agentId }
        if (needsReflush) {
            scheduleCoalesceFlush(agentId)
        }
    }

    private fun upsertLocalEntry(entry: TranscriptEntry, ownerAgentId: String? = activeAgentId) {
        val agentId = activeAgentId
        synchronized(pendingEntriesLock) {
            pendingTranscriptMap[entry.id] = entry
            if (isUserOptimisticEntryId(entry.id) && !ownerAgentId.isNullOrBlank()) {
                pendingOptimisticByAgent.getOrPut(ownerAgentId) { LinkedHashMap() }[entry.id] = entry
            }
            if (!agentId.isNullOrBlank()) {
                recordEntryRevisionLocked(agentId, entry.id)
            }
        }
        agentId?.let { flushTranscriptState(it) }
    }

    private fun removeEntriesLocally(ids: List<String>) {
        val set = ids.toSet()
        val agentId = activeAgentId
        synchronized(pendingEntriesLock) {
            set.forEach { pendingTranscriptMap.remove(it) }
            if (!agentId.isNullOrBlank()) {
                recordRemovedRevisionsLocked(agentId, set)
            }
        }
        agentId?.let { flushTranscriptState(it) }
    }

    private suspend fun readCachedTranscriptSafe(cacheKey: String): List<TranscriptEntry>? {
        return try {
            val entity = db.transcriptCacheDao().getTranscript(cacheKey) ?: return null
            json.decodeFromString<List<TranscriptEntry>>(entity.entriesJson)
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            android.util.Log.w("ChatRepository", "Clearing unreadable transcript cache ($cacheKey): ${t.message}")
            runCatching { db.transcriptCacheDao().deleteTranscript(cacheKey) }
            null
        }
    }

    private suspend fun readHomeSnapshotSafe(hostId: String): HomeSnapshotEntity? {
        return try {
            db.homeSnapshotDao().getSnapshot(hostId)
        } catch (ce: CancellationException) {
            throw ce
        } catch (t: Throwable) {
            android.util.Log.w("ChatRepository", "Clearing unreadable home snapshot cache ($hostId): ${t.message}")
            runCatching { db.homeSnapshotDao().deleteForHost(hostId) }
            null
        }
    }

    private suspend fun persistTranscriptTail(agentId: String, tail: List<TranscriptEntry>) {
        val hostId = currentHostId
        val cacheKey = HostKeyHelper.scopedKey(hostId, agentId)
        val boundedJson = encodeBoundedTranscriptTailJson(tail, json)
        if (boundedJson == null) {
            runCatching { db.transcriptCacheDao().deleteTranscript(cacheKey) }
            return
        }
        runCatching {
            db.transcriptCacheDao().upsertTranscript(
                CachedTranscriptEntity(
                    cacheKey = cacheKey,
                    hostId = hostId,
                    agentId = agentId,
                    entriesJson = boundedJson,
                    updatedAt = System.currentTimeMillis()
                )
            )
            db.transcriptCacheDao().pruneLru(hostId)
        }
    }

    private suspend fun purgeAgentLocalState(agentId: String) {
        _homeState.update { st ->
            st.copy(agents = st.agents.filterNot { it.id == agentId })
        }
        agentTranscriptCache.remove(agentId)
        agentNormalizedCache.remove(agentId)
        synchronized(pendingEntriesLock) {
            pendingOptimisticByAgent.remove(agentId)
            clearAgentRevisionsLocked(agentId)
        }
        ChatReadStateStore.remove(context, currentHostId, agentId)
        val key = HostKeyHelper.scopedKey(currentHostId, agentId)
        db.draftDao().deleteDraft(key)
        db.transcriptCacheDao().deleteTranscript(key)
        db.outboxDao().deleteForAgent(currentHostId, agentId)
        scheduleHomeSnapshotSave()
    }

    companion object {
        private const val LOCAL_MAIN_CLEARED = "__cleared__"

        /**
         * Clears persistent WebView cookies/WebStorage, in-memory media/voice caches, Coil
         * memory/disk caches, MediaDiskCache, VoiceMemoPlaybackEngine, and temporary cacheDir
         * preview/viewer files on sign-out, unpair, device revocation, or account switch.
         * Safe on background threads and under Robolectric unit tests.
         */
        internal fun clearPersistentWebViewAndMediaCaches(context: Context? = null) {
            val appCtx = (context?.applicationContext ?: context)
                ?: runCatching { AppContextHolder.getAppContext() }.getOrNull()
                ?: runCatching { RokBotApp.instance }.getOrNull()

            runCatching { AttachmentChunkDataSource.clearMetaCache() }
            runCatching { clearVoiceCallDetailCache() }
            runCatching { clearVideoPosterMemoryCache() }
            runCatching { clearLinkPreviewCaches() }
            runCatching { clearAvatarDataUriByteCache() }
            runCatching { clearIdleAvatarRasterCache() }
            runCatching { UiChrome.clearAvatarCache() }
            runCatching { ZoomImageView.clearStaticCaches() }
            runCatching { VoiceMemoTranscriptCache.clear() }
            runCatching { InlineFaviconCache.clear() }

            val clearMainThreadData = {
                runCatching { VoiceMemoPlaybackEngine.clearSession() }
                if (appCtx != null) {
                    runCatching { SingletonImageLoader.get(appCtx).memoryCache?.clear() }
                }
                runCatching {
                    CookieManager.getInstance().apply {
                        removeAllCookies(null)
                        flush()
                    }
                }
                runCatching {
                    WebStorage.getInstance().deleteAllData()
                }
            }
            val mainLooper = runCatching { Looper.getMainLooper() }.getOrNull()
            if (mainLooper == null || Looper.myLooper() == mainLooper) {
                clearMainThreadData()
            } else {
                runCatching { Handler(mainLooper).post { clearMainThreadData() } }
                    .onFailure { clearMainThreadData() }
            }

            if (appCtx != null) {
                runCatching { SingletonImageLoader.get(appCtx).diskCache?.clear() }
                runCatching { MediaDiskCache.clearAll(appCtx) }
                runCatching { clearPreviewAndViewerCacheFiles(appCtx.cacheDir) }
                runCatching { File(appCtx.cacheDir, "shared_images").deleteRecursively() }
            }
        }

        internal fun buildScopedSuggestionCacheKey(
            hostKey: String,
            hostId: String,
            agentId: String,
            stateKey: String,
            locale: String
        ): String = "$hostKey|$hostId|$agentId|$stateKey|$locale"

        internal fun resolveUnreadAnchorFromLastRead(
            entries: List<TranscriptEntry>,
            lastReadEntryId: String?,
            lastViewedAtMs: Long = 0L,
            isExplicitUnread: Boolean = false
        ): String? {
            if (entries.isEmpty()) return null
            if (isExplicitUnread) {
                if (lastReadEntryId.isNullOrBlank()) return null
                val idx = entries.indexOfFirst { it.id == lastReadEntryId }
                if (idx < 0 || idx >= entries.lastIndex) return null
                return entries.subList(idx + 1, entries.size)
                    .firstOrNull { entry ->
                        !entry.id.startsWith("local-") &&
                            entry.role != "user" &&
                            entry.kind != "user-attachment" &&
                            (lastViewedAtMs <= 0L || entry.effectiveTimestampMs <= 0L || entry.effectiveTimestampMs > lastViewedAtMs)
                    }
                    ?.id
            }
            val latestUserIdx = entries.indexOfLast { it.role == "user" || it.kind == "user-attachment" }
            val latestUserTs = if (latestUserIdx >= 0) entries[latestUserIdx].effectiveTimestampMs else 0L
            val lastReadIdx = if (!lastReadEntryId.isNullOrBlank()) entries.indexOfFirst { it.id == lastReadEntryId } else -1
            if (lastReadIdx < 0 && lastViewedAtMs <= 0L) return null
            val startIdx = if (lastReadIdx >= 0) {
                maxOf(lastReadIdx, latestUserIdx) + 1
            } else {
                (latestUserIdx + 1).coerceAtLeast(0)
            }
            if (startIdx >= entries.size) return null
            val cutoffTs = maxOf(lastViewedAtMs, latestUserTs)
            for (i in startIdx until entries.size) {
                val entry = entries[i]
                if (!entry.id.startsWith("local-") &&
                    entry.role != "user" &&
                    entry.kind != "user-attachment" &&
                    (cutoffTs <= 0L || entry.effectiveTimestampMs <= 0L || entry.effectiveTimestampMs > cutoffTs)
                ) {
                    return entry.id
                }
            }
            return null
        }

        internal fun shouldDeliverFallbackNotification(
            type: String,
            agentId: String,
            isForeground: Boolean,
            viewingAgentId: String?
        ): Boolean {
            if (type.equals("test", ignoreCase = true)) return true
            if (!isForeground) return true
            val cur = viewingAgentId?.trim().orEmpty()
            return cur.isEmpty() || cur != agentId
        }
    }
}

internal fun reconcileHostSettingsNotifications(
    settings: HostSettings,
    localOverride: Boolean?
): HostSettings = if (localOverride != null && settings.notifications.isEnabled != localOverride) {
    settings.copy(notifications = NotificationsSettings(isEnabled = localOverride))
} else {
    settings
}

internal fun isUserOptimisticEntryId(id: String): Boolean =
    id.startsWith("local-") && !id.startsWith("local-vcall-")

internal fun shouldReconcileOptimisticEntry(local: TranscriptEntry, incoming: TranscriptEntry): Boolean {
    if (!isUserOptimisticEntryId(local.id)) return false
    val nonce = local.clientNonce?.takeIf { it.isNotBlank() } ?: return false
    if (incoming.clientNonce != nonce) return false
    val localHasText = !local.content.isNullOrBlank() || !local.text.isNullOrBlank()
    return if (localHasText) {
        incoming.kind == "message" && incoming.role == "user"
    } else {
        incoming.kind == "user-attachment" || (incoming.kind == "message" && incoming.role == "user")
    }
}

internal fun shouldReconcileOutboxItem(item: OutboxItemEntity, incoming: TranscriptEntry): Boolean {
    if (incoming.clientNonce != item.clientNonce) return false
    val localHasText = item.prompt.isNotBlank()
    return if (localHasText) {
        incoming.kind == "message" && incoming.role == "user"
    } else {
        incoming.kind == "user-attachment" || (incoming.kind == "message" && incoming.role == "user")
    }
}

internal fun sortTranscriptEntries(entries: Collection<TranscriptEntry>): List<TranscriptEntry> {
    val optimistic = entries.filter { isUserOptimisticEntryId(it.id) }
        .sortedBy { it.effectiveTimestampMs }
    val ordered = entries.filterNot { isUserOptimisticEntryId(it.id) }
        .sortedWith(
            compareBy<TranscriptEntry> { if (it.seq > 0L) it.seq else Long.MAX_VALUE }
                .thenBy { it.effectiveTimestampMs }
        )
        .toMutableList()
    for (local in optimistic) {
        val localTs = local.effectiveTimestampMs
        val insertAt = ordered.indexOfFirst { server ->
            val serverTs = server.effectiveTimestampMs
            serverTs > localTs || (serverTs == localTs && server.role == "assistant")
        }
        if (insertAt >= 0) ordered.add(insertAt, local) else ordered.add(local)
    }
    return ordered
}

internal data class DeleteRollbackPlan(
    val agentId: String,
    val activeAtDelete: Boolean,
    val removedFromActive: List<TranscriptEntry>,
    val removedOptimistic: List<TranscriptEntry>
)

internal data class DeleteRollbackOutcome(
    val restoredActiveIds: List<String> = emptyList(),
    val inactiveTail: List<TranscriptEntry>? = null
)

internal fun prepareDeleteRollback(
    agentId: String,
    ids: List<String>,
    activeAgentId: String?,
    pendingTranscriptMap: MutableMap<String, TranscriptEntry>,
    pendingOptimisticByAgent: MutableMap<String, LinkedHashMap<String, TranscriptEntry>>
): DeleteRollbackPlan {
    val idSet = ids.toSet()
    val active = activeAgentId == agentId
    val removedFromActive = if (active) {
        idSet.mapNotNull { id -> pendingTranscriptMap.remove(id) }
    } else {
        emptyList()
    }
    val removedOptimistic = mutableListOf<TranscriptEntry>()
    val table = pendingOptimisticByAgent[agentId]
    if (table != null) {
        val iterator = table.entries.iterator()
        while (iterator.hasNext()) {
            val entry = iterator.next()
            if (entry.key in idSet || entry.value.id in idSet) {
                removedOptimistic.add(entry.value)
                iterator.remove()
            }
        }
        if (table.isEmpty()) pendingOptimisticByAgent.remove(agentId)
    }
    return DeleteRollbackPlan(
        agentId = agentId,
        activeAtDelete = active,
        removedFromActive = removedFromActive,
        removedOptimistic = removedOptimistic
    )
}

internal fun applyDeleteRollback(
    plan: DeleteRollbackPlan,
    activeAgentId: String?,
    pendingTranscriptMap: MutableMap<String, TranscriptEntry>,
    pendingOptimisticByAgent: MutableMap<String, LinkedHashMap<String, TranscriptEntry>>,
    agentTranscriptCache: MutableMap<String, List<TranscriptEntry>>
): DeleteRollbackOutcome {
    val agentId = plan.agentId
    val allRemoved = (plan.removedFromActive + plan.removedOptimistic).distinctBy { it.id }
    val optimisticToRestore = (plan.removedOptimistic + plan.removedFromActive)
        .filter { isUserOptimisticEntryId(it.id) }
        .distinctBy { it.id }
    if (optimisticToRestore.isNotEmpty()) {
        val table = pendingOptimisticByAgent.getOrPut(agentId) { LinkedHashMap() }
        for (entry in optimisticToRestore) {
            if (entry.id !in table) table[entry.id] = entry
        }
    }
    if (activeAgentId == agentId) {
        val restored = mutableListOf<String>()
        for (entry in allRemoved) {
            if (entry.id !in pendingTranscriptMap) {
                pendingTranscriptMap[entry.id] = entry
                restored.add(entry.id)
            }
        }
        return DeleteRollbackOutcome(restoredActiveIds = restored)
    }
    val missingServerEntries = allRemoved.filter { entry ->
        !isUserOptimisticEntryId(entry.id) && !entry.id.startsWith("local-")
    }
    if (missingServerEntries.isEmpty()) {
        return DeleteRollbackOutcome()
    }
    var tail = agentTranscriptCache[agentId].orEmpty()
    for (entry in missingServerEntries) {
        tail = upsertCachedTranscriptEntry(tail, entry, maxEntries = 80)
    }
    agentTranscriptCache[agentId] = tail
    return DeleteRollbackOutcome(inactiveTail = tail)
}

internal fun mergeRefreshedTranscriptWindow(
    existingEntries: List<TranscriptEntry>,
    freshWindowEntries: List<TranscriptEntry>,
    existingNextBeforeSeq: Long?,
    freshNextBeforeSeq: Long?,
    fetchStartRevision: Long = Long.MAX_VALUE,
    entryRevisions: Map<String, Long> = emptyMap(),
    removedRevisions: Map<String, Long> = emptyMap(),
    inFlightNonces: Set<String> = emptySet(),
    existingCursorAuthoritative: Boolean = true
): Pair<List<TranscriptEntry>, Long?> {
    val filteredFresh = freshWindowEntries.filter { (removedRevisions[it.id] ?: 0L) <= fetchStartRevision }
    val (existingLocal, existingServer) = existingEntries.partition { it.id.startsWith("local-") }
    val existingServerById = existingServer.associateBy { it.id }
    val reconciledFresh = filteredFresh.map { fresh ->
        val existing = existingServerById[fresh.id]
        if (existing != null && (entryRevisions[fresh.id] ?: 0L) > fetchStartRevision) {
            val existingStreaming = existing.isStreaming == true || existing.streaming == true
            val freshFinalized = fresh.isStreaming != true && fresh.streaming != true
            if (existingStreaming && freshFinalized) fresh else existing
        } else {
            fresh
        }
    }
    val freshIds = filteredFresh.map { it.id }.toHashSet()
    val freshFirstSeq = filteredFresh.firstOrNull()?.seq ?: 0L
    val existingLastSeq = existingServer.lastOrNull()?.seq ?: 0L
    val overlaps = filteredFresh.isNotEmpty() && existingServer.isNotEmpty() && (
        existingServer.any { it.id in freshIds } ||
            (freshFirstSeq > 0L && existingLastSeq >= freshFirstSeq)
        )
    val olderPrefix = if (overlaps) {
        existingServer.filter {
            it.id !in freshIds && (freshFirstSeq <= 0L || it.seq < freshFirstSeq)
        }
    } else {
        emptyList()
    }
    val newerFromSse = existingServer.filter {
        it.id !in freshIds && (entryRevisions[it.id] ?: 0L) > fetchStartRevision
    }
    val mergedServerMap = LinkedHashMap<String, TranscriptEntry>()
    for (entry in olderPrefix) mergedServerMap[entry.id] = entry
    for (entry in reconciledFresh) mergedServerMap[entry.id] = entry
    for (entry in newerFromSse) mergedServerMap[entry.id] = entry
    val mergedServer = sortTranscriptEntries(mergedServerMap.values)

    val serverNonces = mergedServer.mapNotNull { it.clientNonce?.takeIf(String::isNotBlank) }.toHashSet()
    val serverCallIds = mergedServer.mapNotNull { it.call?.callId?.takeIf(String::isNotBlank) }.toHashSet()
    val preservedLocal = existingLocal.filter { local ->
        val liveLocal = (entryRevisions[local.id] ?: 0L) > fetchStartRevision ||
            (!local.clientNonce.isNullOrBlank() && local.clientNonce in inFlightNonces)
        if (!liveLocal) return@filter false
        if (isUserOptimisticEntryId(local.id)) {
            mergedServer.none { shouldReconcileOptimisticEntry(local, it) }
        } else {
            val nonceUnreconciled = local.clientNonce.isNullOrBlank() || local.clientNonce !in serverNonces
            val callUnreconciled = local.call?.callId.isNullOrBlank() ||
                local.call?.callId !in serverCallIds
            nonceUnreconciled && callUnreconciled
        }
    }
    val finalMap = LinkedHashMap<String, TranscriptEntry>()
    for (entry in mergedServer) finalMap[entry.id] = entry
    for (entry in preservedLocal) finalMap[entry.id] = entry
    val finalList = sortTranscriptEntries(finalMap.values)
    val nextBefore = if (olderPrefix.isNotEmpty()) {
        existingNextBeforeSeq ?: if (existingCursorAuthoritative) null else freshNextBeforeSeq
    } else {
        freshNextBeforeSeq
    }
    return finalList to nextBefore
}

internal fun upsertCachedTranscriptEntry(
    existing: List<TranscriptEntry>,
    entry: TranscriptEntry,
    maxEntries: Int = 80
): List<TranscriptEntry> {
    if (entry.id.startsWith("local-")) return existing
    val cleaned = existing.filterNot { it.id.startsWith("local-") }.toMutableList()
    val idx = cleaned.indexOfFirst { it.id == entry.id }
    if (idx >= 0) {
        cleaned[idx] = entry
    } else {
        cleaned.add(entry)
    }
    cleaned.sortWith(compareBy<TranscriptEntry> { if (it.seq > 0L) it.seq else Long.MAX_VALUE }.thenBy { it.effectiveTimestampMs })
    return if (cleaned.size > maxEntries) cleaned.takeLast(maxEntries) else cleaned
}

internal fun removeCachedTranscriptEntries(
    existing: List<TranscriptEntry>,
    ids: Collection<String>
): List<TranscriptEntry> {
    if (ids.isEmpty()) return existing
    val dropSet = ids.toHashSet()
    return existing.filterNot { it.id in dropSet }
}

internal fun shouldFallbackTranscriptRpc(
    err: Throwable?,
    window: TranscriptWindowResponse?,
    expectsHistory: Boolean,
    isUnsupported: Boolean
): Boolean {
    if (isUnsupported) return true
    if (window != null && window.entries.isEmpty() && expectsHistory) return true
    if (err != null) return false
    return false
}

internal fun isActiveChatTranscriptStale(
    agent: AgentSummary,
    currentEntries: List<TranscriptEntry>
): Boolean {
    val serverEntries = currentEntries.filterNot { it.id.startsWith("local-") }
    val loadedIds = serverEntries.map { it.id }.toHashSet()
    val newestId = agent.newestEntryId?.takeIf { it.isNotBlank() }
    if (newestId != null && newestId !in loadedIds) return true
    val lastMsgId = agent.lastMessageId?.takeIf { it.isNotBlank() }
    if (lastMsgId != null && lastMsgId !in loadedIds) return true
    val lastMsgAt = agent.lastMessageAt ?: 0L
    if (lastMsgAt > 0L) {
        val newestLoadedTs = serverEntries.maxOfOrNull { it.effectiveTimestampMs } ?: 0L
        if (serverEntries.isEmpty() || lastMsgAt > newestLoadedTs + 1000L) {
            return true
        }
    }
    return false
}

internal class StreamFlushPacer(
    private val minIntervalMs: Long = 50L,
    private val maxIntervalMs: Long = 500L,
    private val maxDutyCycle: Double = 0.5,
    private val relaxWeight: Double = 0.25
) {
    var currentIntervalMs: Long = minIntervalMs
        private set

    fun recordFlushDuration(flushDurationMs: Long): Long {
        val safeDur = flushDurationMs.coerceAtLeast(0L)
        val targetFromDuty = (safeDur.toDouble() / maxDutyCycle).toLong().coerceIn(minIntervalMs, maxIntervalMs)
        val blended = if (targetFromDuty >= currentIntervalMs) {
            targetFromDuty
        } else {
            (currentIntervalMs + (targetFromDuty - currentIntervalMs) * relaxWeight).toLong()
        }
        currentIntervalMs = blended.coerceIn(minIntervalMs, maxIntervalMs)
        return currentIntervalMs
    }

    fun reset() {
        currentIntervalMs = minIntervalMs
    }
}

internal fun mergeSectionCollapsed(
    current: Map<String, Boolean>,
    fromDb: Map<String, Boolean>
): Map<String, Boolean> = current + fromDb

internal fun lookupSectionCollapsed(
    collapsed: Map<String, Boolean>,
    key: String
): Boolean = collapsed[key.lowercase()] == true || collapsed[key] == true

internal fun parseNotificationTimestampMs(createdAt: String): Long? {
    val clean = createdAt.trim()
    if (clean.isEmpty()) return null
    clean.toLongOrNull()?.let { raw ->
        return if (raw in 1L..9_999_999_999L) raw * 1000L else raw
    }
    return runCatching { Instant.parse(clean).toEpochMilli() }.getOrNull()
}

internal fun shouldCountUnreadNotification(
    notif: NotificationItem,
    existingIds: Set<String>,
    lastReadAtMs: Long
): Boolean {
    if (notif.id.isNotBlank() && notif.id in existingIds) return false
    if (lastReadAtMs > 0L) {
        val tsMs = parseNotificationTimestampMs(notif.createdAt)
        if (tsMs != null && tsMs <= lastReadAtMs) return false
    }
    return true
}

internal fun sanitizeAgentReadState(
    ag: AgentSummary,
    activeId: String?,
    explicitUnread: Set<String>,
    watermarks: Map<String, Long>,
    nowMs: Long = System.currentTimeMillis()
): AgentSummary {
    if (ag.id in explicitUnread) return ag
    if (ag.id == activeId) {
        return ag.copy(
            hasUnread = false,
            unreadCount = 0,
            lastViewedAt = maxOf(ag.lastViewedAt, ag.lastMessageAt ?: 0L, nowMs)
        )
    }
    val wm = watermarks[ag.id]
    val msgAt = ag.lastMessageAt ?: 0L
    if (wm != null && msgAt <= wm) {
        return ag.copy(
            hasUnread = false,
            unreadCount = 0,
            lastViewedAt = maxOf(ag.lastViewedAt, wm)
        )
    }
    return ag
}

private val UNREAD_OFF_CHAT_CHANNEL_PREFIXES = listOf("voice:", "meeting:", "meeting-request:")

private fun isUnreadOffChatChannel(channel: String?): Boolean {
    if (channel.isNullOrBlank()) return false
    return channel == "voice" || UNREAD_OFF_CHAT_CHANNEL_PREFIXES.any { channel.startsWith(it) }
}

internal fun isUnreadTriggeringTranscriptEntry(entry: TranscriptEntry): Boolean {
    if (entry.id.startsWith("local-")) return false
    if (entry.branched == true) return false
    if (entry.kind == "user-attachment") return false
    return when (entry.kind) {
        "message" -> {
            if (entry.role == "user" || entry.role == "system") return false
            if (entry.toAgent != null) return false
            if (entry.fromAgent != null && entry.fromAgent !is JsonNull) return false
            !isUnreadOffChatChannel(entry.channel)
        }
        "send-message" -> {
            val msgType = runCatching { entry.message?.get("type")?.jsonPrimitive?.contentOrNull }.getOrNull()
            val msgChannel = runCatching { entry.message?.get("channel")?.jsonPrimitive?.contentOrNull }.getOrNull()
                ?: entry.channel
            if (msgType != "voice-call-receipt" && isUnreadOffChatChannel(msgChannel)) return false
            true
        }
        "agent-message", "voice-call-receipt", "approval", "form", "render-card" -> true
        else -> false
    }
}

internal fun shouldMarkBackgroundTranscriptEntryUnread(
    entry: TranscriptEntry,
    existingTailIds: Set<String>,
    agent: AgentSummary?,
    readWatermarkMs: Long
): Boolean {
    if (!isUnreadTriggeringTranscriptEntry(entry)) return false
    if (agent?.isRunning == true || agent?.isComposingMessage == true) return false
    if (entry.id.isNotBlank() && entry.id in existingTailIds) return false
    if (agent != null && entry.id.isNotBlank() && entry.id == agent.lastMessageId) return false
    val effectiveWatermark = maxOf(readWatermarkMs, agent?.lastViewedAt ?: 0L)
    if (effectiveWatermark > 0L && entry.effectiveTimestampMs > 0L && entry.effectiveTimestampMs <= effectiveWatermark) {
        return false
    }
    return true
}
