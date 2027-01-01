package dev.rokbot.app.ui.chat

import android.content.Context
import android.net.Uri
import android.widget.Toast
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.contextmenu.provider.LocalTextContextMenuToolbarProvider
import androidx.compose.foundation.text.contextmenu.provider.TextContextMenuDataProvider
import androidx.compose.foundation.text.contextmenu.provider.TextContextMenuProvider
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.PlaylistPlay
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.Pause
import androidx.compose.material.icons.rounded.PlayArrow
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithCache
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalTextToolbar
import androidx.compose.ui.platform.LocalViewConfiguration
import androidx.compose.ui.platform.TextToolbarStatus
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import dev.rokbot.app.data.local.MediaDiskCache
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.RokBotSandTokens
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotMotion
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream
import java.util.LinkedHashMap
import java.util.Locale
import kotlin.math.abs

internal fun buildVoiceMemoTtsCacheFileName(
    hostKey: String,
    agentId: String,
    voiceId: String?,
    text: String,
    ext: String
): String {
    val normalizedHost = hostKey.trim().lowercase(Locale.US).trimEnd('/')
    val rawKey = "$normalizedHost|${agentId.trim()}|${voiceId?.trim().orEmpty()}|$text"
    val hash = MediaDiskCache.sha256Hex(rawKey).take(32)
    val cleanExt = ext.trim().trimStart('.').lowercase(Locale.US).ifBlank { "mp3" }
    return "preview_vm_$hash.$cleanExt"
}

internal fun writeVoiceMemoTtsCacheFileAtomically(
    cacheDir: File,
    fileName: String,
    bytes: ByteArray
): File {
    cacheDir.mkdirs()
    val target = File(cacheDir, fileName)
    val tmp = File(cacheDir, "${fileName}.${System.nanoTime()}.tmp")
    try {
        FileOutputStream(tmp).use { out ->
            out.write(bytes)
            out.flush()
        }
        if (target.exists()) target.delete()
        if (!tmp.renameTo(target)) {
            tmp.copyTo(target, overwrite = true)
            tmp.delete()
        }
        runCatching { target.setLastModified(System.currentTimeMillis()) }
        return target
    } catch (t: Throwable) {
        runCatching { tmp.delete() }
        throw t
    }
}

internal fun buildVoiceMemoKey(
    agentId: String,
    ref: AttachmentRef,
    transcript: String?,
    estimatedFallbackMs: Long,
    entryId: String? = null
): String {
    val disambiguator = ref.resolvedPath?.takeIf { it.isNotBlank() }
        ?: "${ref.resolvedName}:${transcript?.hashCode() ?: 0}:$estimatedFallbackMs"
    val cleanEntryId = entryId?.trim()?.takeIf { it.isNotEmpty() }
    return if (cleanEntryId != null) "$agentId:$cleanEntryId:$disambiguator" else "$agentId:$disambiguator"
}

internal object AudioBubbleCoordinator {
    private data class Entry(
        val onStart: () -> Unit,
        val onPause: () -> Unit
    )

    private val lock = Any()
    private val entries = LinkedHashMap<String, Entry>()
    private var activeKey: String? = null
    private var playlistAgentId: String? = null
    private var playlistKeys: List<String> = emptyList()
    private var playlistEntryByKey: Map<String, String> = emptyMap()
    private var pendingAutoStartKey: String? = null
    private var scrollToEntryCallback: ((String) -> Unit)? = null
    private var enginePauseFallback: ((String) -> Unit)? = null
    private var engineAutoStartFallback: ((String) -> Boolean)? = null
    private var engineOwnsKeyCheck: ((String) -> Boolean)? = null
    private val _autoAdvanceEnabled = MutableStateFlow(false)
    val autoAdvanceEnabled: StateFlow<Boolean> = _autoAdvanceEnabled.asStateFlow()
    private val _activeMemoKey = MutableStateFlow<String?>(null)
    val activeMemoKey: StateFlow<String?> = _activeMemoKey.asStateFlow()
    private val _lastInteractedMemoKey = MutableStateFlow<String?>(null)
    val lastInteractedMemoKey: StateFlow<String?> = _lastInteractedMemoKey.asStateFlow()

    internal fun installEngineHooks(
        onPauseFallback: (String) -> Unit,
        onAutoStartFallback: (String) -> Boolean,
        ownsKey: (String) -> Boolean
    ) {
        synchronized(lock) {
            enginePauseFallback = onPauseFallback
            engineAutoStartFallback = onAutoStartFallback
            engineOwnsKeyCheck = ownsKey
        }
    }

    internal fun clearEngineHooksForTest() {
        synchronized(lock) {
            enginePauseFallback = null
            engineAutoStartFallback = null
            engineOwnsKeyCheck = null
        }
    }

    fun updatePlaylistOrder(
        agentId: String,
        orderedMemos: List<Pair<String, String>>,
        onScrollToEntry: ((String) -> Unit)? = null
    ) {
        synchronized(lock) {
            playlistAgentId = agentId
            playlistKeys = orderedMemos.map { it.first }
            playlistEntryByKey = orderedMemos.toMap()
            scrollToEntryCallback = onScrollToEntry
        }
    }

    fun clearPlaylist(agentId: String) {
        synchronized(lock) {
            if (playlistAgentId == agentId) {
                playlistAgentId = null
                playlistKeys = emptyList()
                playlistEntryByKey = emptyMap()
                pendingAutoStartKey = null
                scrollToEntryCallback = null
            }
        }
    }

    fun register(memoKey: String, onStart: () -> Unit, onPause: () -> Unit) {
        val autoStartAction: (() -> Unit)? = synchronized(lock) {
            entries[memoKey] = Entry(onStart = onStart, onPause = onPause)
            if (pendingAutoStartKey == memoKey && _autoAdvanceEnabled.value) {
                pendingAutoStartKey = null
                activeKey = memoKey
                _activeMemoKey.value = memoKey
                _lastInteractedMemoKey.value = memoKey
                onStart
            } else {
                null
            }
        }
        autoStartAction?.invoke()
    }

    fun unregister(memoKey: String) {
        synchronized(lock) {
            entries.remove(memoKey)
            if (activeKey == memoKey) {
                activeKey = null
                _activeMemoKey.value = null
            }
        }
    }

    /** Detaches a disposed view without killing active playback owned by [VoiceMemoPlaybackEngine]. */
    fun detachView(memoKey: String) {
        synchronized(lock) {
            entries.remove(memoKey)
            if (activeKey == memoKey && engineOwnsKeyCheck?.invoke(memoKey) != true) {
                activeKey = null
                _activeMemoKey.value = null
            }
        }
    }

    /** Migrates coordinator state cleanly when a synthesizing memo resolves its finalized path. */
    fun rebindKey(oldKey: String, newKey: String) {
        if (oldKey == newKey) return
        synchronized(lock) {
            val moved = entries.remove(oldKey)
            if (moved != null && !entries.containsKey(newKey)) {
                entries[newKey] = moved
            }
            if (activeKey == oldKey) {
                activeKey = newKey
                _activeMemoKey.value = newKey
            }
            if (_lastInteractedMemoKey.value == oldKey) {
                _lastInteractedMemoKey.value = newKey
            }
            if (pendingAutoStartKey == oldKey) {
                pendingAutoStartKey = newKey
            }
        }
    }

    fun activate(memoKey: String) {
        var previousPause: (() -> Unit)? = null
        var fallbackKey: String? = null
        var fallbackFn: ((String) -> Unit)? = null
        synchronized(lock) {
            if (pendingAutoStartKey != memoKey) {
                pendingAutoStartKey = null
            }
            val prevKey = activeKey
            if (prevKey != null && prevKey != memoKey) {
                val entry = entries[prevKey]
                if (entry != null) {
                    previousPause = entry.onPause
                } else {
                    fallbackKey = prevKey
                    fallbackFn = enginePauseFallback
                }
            }
            activeKey = memoKey
            _activeMemoKey.value = memoKey
            _lastInteractedMemoKey.value = memoKey
        }
        previousPause?.invoke()
        if (fallbackKey != null) {
            fallbackFn?.invoke(fallbackKey!!)
        }
    }

    fun pauseActive(memoKey: String? = null) {
        var pause: (() -> Unit)? = null
        var fallbackKey: String? = null
        var fallbackFn: ((String) -> Unit)? = null
        synchronized(lock) {
            pendingAutoStartKey = null
            val key = activeKey ?: return@synchronized
            if (memoKey != null && key != memoKey) return@synchronized
            activeKey = null
            _activeMemoKey.value = null
            val entry = entries[key]
            if (entry != null) {
                pause = entry.onPause
            } else {
                fallbackKey = key
                fallbackFn = enginePauseFallback
            }
        }
        pause?.invoke()
        if (fallbackKey != null) {
            fallbackFn?.invoke(fallbackKey!!)
        }
    }

    fun onPlaybackEnded(memoKey: String): Boolean {
        var nextAction: (() -> Unit)? = null
        var engineAutoStartKey: String? = null
        var engineAutoStartFn: ((String) -> Boolean)? = null
        var scrollTargetEntryId: String? = null
        var pendingFallbackKey: String? = null
        synchronized(lock) {
            if (activeKey == memoKey) {
                activeKey = null
                _activeMemoKey.value = null
            }
            if (!_autoAdvanceEnabled.value) return@synchronized
            val nextKey: String? = if (playlistKeys.isNotEmpty() && memoKey in playlistKeys) {
                val pIdx = playlistKeys.indexOf(memoKey)
                if (pIdx >= 0 && pIdx + 1 < playlistKeys.size) playlistKeys[pIdx + 1] else null
            } else {
                val keys = entries.keys.toList()
                val idx = keys.indexOf(memoKey)
                if (idx >= 0 && idx + 1 < keys.size) keys[idx + 1] else null
            }
            if (nextKey != null) {
                val registeredNext = entries[nextKey]
                if (registeredNext != null) {
                    pendingAutoStartKey = null
                    activeKey = nextKey
                    _activeMemoKey.value = nextKey
                    _lastInteractedMemoKey.value = nextKey
                    nextAction = registeredNext.onStart
                } else {
                    pendingFallbackKey = nextKey
                    engineAutoStartKey = nextKey
                    engineAutoStartFn = engineAutoStartFallback
                }
            }
        }
        if (nextAction != null) {
            nextAction?.invoke()
            return true
        }
        if (engineAutoStartKey != null && engineAutoStartFn != null) {
            val started = engineAutoStartFn!!.invoke(engineAutoStartKey!!)
            if (started) {
                synchronized(lock) {
                    pendingAutoStartKey = null
                    activeKey = engineAutoStartKey
                    _activeMemoKey.value = engineAutoStartKey
                    _lastInteractedMemoKey.value = engineAutoStartKey
                }
                return true
            }
        }
        if (pendingFallbackKey != null) {
            synchronized(lock) {
                pendingAutoStartKey = pendingFallbackKey
                activeKey = pendingFallbackKey
                _activeMemoKey.value = pendingFallbackKey
                _lastInteractedMemoKey.value = pendingFallbackKey
                scrollTargetEntryId = playlistEntryByKey[pendingFallbackKey]
            }
            if (!scrollTargetEntryId.isNullOrBlank()) {
                scrollToEntryCallback?.invoke(scrollTargetEntryId!!)
            }
            return true
        }
        return false
    }

    fun claimAutoPlayIfIdle(memoKey: String): Boolean {
        return synchronized(lock) {
            if (!_autoAdvanceEnabled.value || activeKey != null || pendingAutoStartKey != null) {
                false
            } else {
                activeKey = memoKey
                _activeMemoKey.value = memoKey
                _lastInteractedMemoKey.value = memoKey
                true
            }
        }
    }

    fun setAutoAdvanceEnabled(enabled: Boolean) {
        synchronized(lock) {
            _autoAdvanceEnabled.value = enabled
            if (!enabled) pendingAutoStartKey = null
        }
    }

    fun toggleAutoAdvance(): Boolean {
        return synchronized(lock) {
            val next = !_autoAdvanceEnabled.value
            _autoAdvanceEnabled.value = next
            if (!next) pendingAutoStartKey = null
            next
        }
    }

    internal fun resetForTest() {
        synchronized(lock) {
            entries.clear()
            activeKey = null
            playlistAgentId = null
            playlistKeys = emptyList()
            playlistEntryByKey = emptyMap()
            pendingAutoStartKey = null
            scrollToEntryCallback = null
            _activeMemoKey.value = null
            _lastInteractedMemoKey.value = null
            _autoAdvanceEnabled.value = false
        }
        VoiceMemoPlaybackEngine.resetForTest()
    }
}

private val BASE_WAVEFORM_PATTERN = floatArrayOf(
    0.32f, 0.56f, 0.44f, 0.85f, 0.62f, 0.48f, 0.94f, 0.72f, 0.51f, 0.36f, 0.78f, 0.92f,
    0.64f, 0.42f, 0.86f, 0.68f, 0.52f, 0.88f, 0.70f, 0.45f, 0.61f, 0.47f, 0.74f, 0.38f,
    0.58f, 0.82f, 0.49f, 0.67f, 0.90f, 0.54f, 0.41f, 0.76f, 0.63f, 0.46f, 0.71f, 0.35f
)

private fun buildWaveformBars(seedSource: String, count: Int = 36): List<Float> {
    val seed = seedSource.hashCode()
    return List(count) { idx ->
        val base = BASE_WAVEFORM_PATTERN[idx % BASE_WAVEFORM_PATTERN.size]
        val jitter = ((abs(seed xor (idx * 2654435761L.toInt())) % 25) - 12) / 100f
        (base + jitter).coerceIn(0.18f, 1.0f)
    }
}

private val WHITESPACE_SPLIT_REGEX = Regex("\\s+")

private fun resamplePeaks(source: List<Float>, targetCount: Int): List<Float> {
    if (source.isEmpty() || targetCount <= 0) return emptyList()
    if (source.size == targetCount) return source.map { it.coerceIn(0.18f, 1.0f) }
    return List(targetCount) { idx ->
        val srcIdx = ((idx.toFloat() / targetCount.toFloat()) * source.size).toInt().coerceIn(0, source.lastIndex)
        source[srcIdx].coerceIn(0.18f, 1.0f)
    }
}

/**
 * Estimates spoken duration immediately from transcript text so voice memos never display `0:00`
 * before audio finishes loading or for text-only voice memos.
 */
data class VoiceMemoPlaybackSnapshot(
    val activeKey: String? = null,
    val isPlaying: Boolean = false,
    val positionMs: Long = 0L,
    val durationMs: Long = 0L
)

object VoiceMemoPlaybackRegistry {
    private val lock = Any()
    private val seekHandlers = mutableMapOf<String, (Long) -> Unit>()
    private val _snapshot = MutableStateFlow(VoiceMemoPlaybackSnapshot())
    val snapshot: StateFlow<VoiceMemoPlaybackSnapshot> = _snapshot.asStateFlow()

    fun register(key: String, seekHandler: (Long) -> Unit) {
        synchronized(lock) { seekHandlers[key] = seekHandler }
    }

    fun unregister(key: String, seekHandler: (Long) -> Unit) {
        synchronized(lock) {
            if (seekHandlers[key] === seekHandler) {
                seekHandlers.remove(key)
                if (_snapshot.value.activeKey == key) {
                    _snapshot.value = VoiceMemoPlaybackSnapshot()
                }
            }
        }
    }

    /** Migrates seek handler and active snapshot key when a synthesizing memo finalizes its key. */
    fun rebindKey(oldKey: String, newKey: String) {
        if (oldKey == newKey) return
        synchronized(lock) {
            val moved = seekHandlers.remove(oldKey)
            if (moved != null && !seekHandlers.containsKey(newKey)) {
                seekHandlers[newKey] = moved
            }
            val cur = _snapshot.value
            if (cur.activeKey == oldKey) {
                _snapshot.value = cur.copy(activeKey = newKey)
            }
        }
    }

    fun updateState(key: String, isPlaying: Boolean, positionMs: Long, durationMs: Long) {
        synchronized(lock) {
            val cur = _snapshot.value
            if (!isPlaying && cur.activeKey != null && cur.activeKey != key && cur.isPlaying) {
                return
            }
            _snapshot.value = VoiceMemoPlaybackSnapshot(
                activeKey = key,
                isPlaying = isPlaying,
                positionMs = positionMs.coerceAtLeast(0L),
                durationMs = durationMs.coerceAtLeast(0L)
            )
        }
    }

    fun seekTo(key: String, positionMs: Long): Boolean {
        val handler = synchronized(lock) { seekHandlers[key] } ?: return false
        val safePos = positionMs.coerceAtLeast(0L)
        handler(safePos)
        synchronized(lock) {
            val cur = _snapshot.value
            if (cur.activeKey == key) {
                _snapshot.value = cur.copy(positionMs = safePos)
            }
        }
        return true
    }
}

fun estimateSpokenDurationMs(text: String?): Long {
    val clean = text?.trim().orEmpty()
    if (clean.isEmpty()) return 0L
    var cjkCount = 0
    var nonCjkChars = 0
    for (ch in clean) {
        if (ch.isWhitespace()) continue
        val block = Character.UnicodeBlock.of(ch)
        if (block == Character.UnicodeBlock.CJK_UNIFIED_IDEOGRAPHS ||
            block == Character.UnicodeBlock.CJK_UNIFIED_IDEOGRAPHS_EXTENSION_A ||
            block == Character.UnicodeBlock.HIRAGANA ||
            block == Character.UnicodeBlock.KATAKANA ||
            block == Character.UnicodeBlock.HANGUL_SYLLABLES
        ) {
            cjkCount++
        } else {
            nonCjkChars++
        }
    }
    val wordCount = if (nonCjkChars > 0) clean.split(WHITESPACE_SPLIT_REGEX).count { it.any { c -> c.code < 0x2E80 && c.isLetterOrDigit() } } else 0
    val cjkMs = cjkCount * 240L
    val wordMs = maxOf(wordCount * 380L, (nonCjkChars * 75L))
    return (cjkMs + wordMs).coerceIn(1000L, 600_000L)
}

/**
 * Option A borderless `26.dp` VoiceMemoPellet:
 * - `bgCard`, `padding = 9.dp`, `paddingEnd = 13.dp`, NO border
 * - `38.dp` transparent ghost Play button with `18.dp` `textPrimary` icon & `0.75f` press opacity
 * - `textPrimary` `1.0` / `0.35` bars with NO circular dot
 * - Vertical `VoiceMemoSpeedStack`: `38.dp` borderless `quaternaryFill` chip + `1.dp` gap + `12.sp` `textTertiary` `tnum` countdown
 * - Immediate `estimateSpokenDurationMs` fallback so never `0:00`
 * - `tapMaxMs = 400ms` -> opens `VoiceMemoTranscriptSheet`
 * - Inline `FailureNotice` + retry
 */
@Composable
fun VoiceMemoPellet(
    ref: AttachmentRef,
    agentId: String,
    repository: ChatRepository,
    modifier: Modifier = Modifier,
    entryId: String? = null,
    isUser: Boolean = false,
    transcript: String? = ref.transcript,
    initialDurationMs: Long? = ref.resolvedDurationMs,
    peaks: List<Float>? = ref.peaks,
    onOpenTranscript: (() -> Unit)? = null,
    attachmentIndex: Int = 0
) {
    AudioWaveformBubble(
        ref = ref,
        agentId = agentId,
        repository = repository,
        modifier = modifier,
        entryId = entryId,
        isUser = isUser,
        transcript = transcript,
        initialDurationMs = initialDurationMs,
        peaks = peaks,
        onOpenTranscript = onOpenTranscript,
        attachmentIndex = attachmentIndex
    )
}

private data class BubbleStreamSpec(
    val uri: Uri,
    val headers: Map<String, String>,
    val isLive: Boolean
)

internal data class VoiceMemoSource(
    val memoKey: String,
    val agentId: String,
    val entryId: String?,
    val ref: AttachmentRef,
    val isUser: Boolean,
    val transcript: String?,
    val estimatedFallbackMs: Long,
    val isZh: Boolean,
    val repository: ChatRepository,
    val attachmentIndex: Int = 0
) {
    val hasAudioSource: Boolean get() = !ref.resolvedPath.isNullOrBlank()
    val isSynthesizing: Boolean get() = !hasAudioSource && ref.resolvedAudioStatus == "synthesizing"
    val isSynthesisFailed: Boolean get() = !hasAudioSource && ref.resolvedAudioStatus == "failed"
    val hasLiveStream: Boolean get() = isSynthesizing && !ref.resolvedLiveStreamUrl.isNullOrBlank()
}

internal data class VoiceMemoEngineState(
    val activeKey: String? = null,
    val activeAgentId: String? = null,
    val activeEntryId: String? = null,
    val isPlaying: Boolean = false,
    val isLoading: Boolean = false,
    val waitingForSynthesis: Boolean = false,
    val isLiveStream: Boolean = false,
    val positionMs: Long = 0L,
    val durationMs: Long = 0L,
    val speed: Float = 1f,
    val loadError: String? = null,
    val hasPlayer: Boolean = false
)

/**
 * Process-scoped owner of the active voice-memo ExoPlayer and playback progress.
 * Keeps playback alive when LazyColumn disposes the visible row while scrolling.
 */
internal object VoiceMemoPlaybackEngine {
    private const val SPEED_CACHE_LIMIT = 64

    private val lock = Any()
    private val scope by lazy { CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate) }
    private var appContext: Context? = null
    private var player: ExoPlayer? = null
    private var playerListener: Player.Listener? = null
    private var progressJob: Job? = null
    private var loadJob: Job? = null
    private var loadGeneration: Long = 0L
    private var currentSource: VoiceMemoSource? = null
    private var currentStreamSpec: BubbleStreamSpec? = null
    private var currentSeekHandler: ((Long) -> Unit)? = null
    private var pendingSeekFraction: Float? = null
    private var pendingSeekBeforeReady: Float? = null
    private var pendingSeekMemoKey: String? = null

    private fun clearPendingSeekFractionLocked() {
        pendingSeekFraction = null
        if (pendingSeekBeforeReady == null) {
            pendingSeekMemoKey = null
        }
    }

    private fun clearPendingSeekBeforeReadyLocked() {
        pendingSeekBeforeReady = null
        if (pendingSeekFraction == null) {
            pendingSeekMemoKey = null
        }
    }
    private var isScrubbing: Boolean = false
    private var retriedFinalizedAfterLiveError: Boolean = false
    private var endDispatchedForPlay: Boolean = false
    private val sawSynthesizingKeys = HashSet<String>()
    private val suppressedAutoPlayKeys = HashSet<String>()
    private val speedByKey = object : LinkedHashMap<String, Float>(32, 0.75f, true) {
        override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, Float>?): Boolean =
            size > SPEED_CACHE_LIMIT
    }
    private val playlistSources = LinkedHashMap<String, VoiceMemoSource>()
    private val playlistAgentIds = HashMap<String, String>()

    private val _state = MutableStateFlow(VoiceMemoEngineState())
    val state: StateFlow<VoiceMemoEngineState> = _state.asStateFlow()

    init {
        attachCoordinatorHooks()
    }

    internal fun attachCoordinatorHooks() {
        AudioBubbleCoordinator.installEngineHooks(
            onPauseFallback = { key -> pauseIfActive(key) },
            onAutoStartFallback = { key -> autoStartPlaylistKey(key) },
            ownsKey = { key -> ownsKey(key) }
        )
    }

    fun ownsKey(memoKey: String): Boolean = synchronized(lock) {
        val st = _state.value
        (st.activeKey == memoKey || currentSource?.memoKey == memoKey) &&
            (st.isPlaying || st.isLoading || st.waitingForSynthesis || st.hasPlayer || player != null)
    }

    internal fun shouldPreserveLiveStreamOnFinalize(
        isPlaying: Boolean,
        isLoading: Boolean,
        hasPlayer: Boolean,
        playWhenReady: Boolean,
        playbackState: Int,
        hasQueuedSeek: Boolean
    ): Boolean {
        val liveActive = isPlaying || isLoading ||
            (hasPlayer && playWhenReady && playbackState != Player.STATE_ENDED)
        if (liveActive) return true
        return !hasQueuedSeek && hasPlayer &&
            playbackState != Player.STATE_IDLE &&
            playbackState != Player.STATE_ENDED
    }

    private fun matchesCurrentSource(source: VoiceMemoSource): Boolean {
        val cur = currentSource ?: return false
        if (cur.memoKey == source.memoKey) return true
        return !source.entryId.isNullOrBlank() &&
            cur.agentId == source.agentId &&
            cur.entryId == source.entryId &&
            cur.attachmentIndex == source.attachmentIndex
    }

    fun stateFor(memoKey: String): Flow<VoiceMemoEngineState?> =
        _state.map { if (it.activeKey == memoKey) it else null }.distinctUntilChanged()

    fun speedFor(memoKey: String): Float = synchronized(lock) {
        speedByKey[memoKey] ?: 1f
    }

    private fun rememberSpeed(memoKey: String, speed: Float) {
        synchronized(lock) {
            speedByKey[memoKey] = speed
        }
    }

    private fun captureContext(context: Context) {
        val app = context.applicationContext ?: context
        synchronized(lock) { appContext = app }
    }

    private fun autoStartPlaylistKey(memoKey: String): Boolean {
        val (ctx, src) = synchronized(lock) { appContext to playlistSources[memoKey] }
        if (ctx == null || src == null) return false
        startOrResume(ctx, src)
        return true
    }

    fun setScrubbing(memoKey: String, scrubbing: Boolean) {
        synchronized(lock) {
            if (_state.value.activeKey == memoKey) {
                isScrubbing = scrubbing
                if (scrubbing) {
                    clearPendingSeekFractionLocked()
                }
            }
        }
    }

    fun setSpeed(memoKey: String, nextSpeed: Float) {
        rememberSpeed(memoKey, nextSpeed)
        val curPlayer: ExoPlayer? = synchronized(lock) {
            if (_state.value.activeKey == memoKey) {
                _state.value = _state.value.copy(speed = nextSpeed)
                player
            } else {
                null
            }
        }
        curPlayer?.setPlaybackSpeed(nextSpeed)
    }

    fun togglePlay(context: Context, source: VoiceMemoSource) {
        captureContext(context)
        val st = _state.value
        val curPlayer = player
        if (st.activeKey == source.memoKey && curPlayer != null &&
            (curPlayer.isPlaying || (curPlayer.playWhenReady && curPlayer.playbackState != Player.STATE_ENDED))
        ) {
            pauseIfActive(source.memoKey)
            AudioBubbleCoordinator.pauseActive(source.memoKey)
            return
        }
        if (st.activeKey == source.memoKey && st.waitingForSynthesis) {
            synchronized(lock) { suppressedAutoPlayKeys.add(source.memoKey) }
            releasePlayerAndClear(keepLastSpeed = true)
            AudioBubbleCoordinator.pauseActive(source.memoKey)
            return
        }
        if (st.activeKey == source.memoKey && st.isLoading) {
            pauseIfActive(source.memoKey)
            AudioBubbleCoordinator.pauseActive(source.memoKey)
            return
        }
        if (source.isSynthesizing && !source.hasLiveStream) {
            synchronized(lock) {
                suppressedAutoPlayKeys.remove(source.memoKey)
                sawSynthesizingKeys.add(source.memoKey)
            }
            prepareActiveSlot(source, waiting = true, loading = false)
            AudioBubbleCoordinator.activate(source.memoKey)
            return
        }
        if (source.isSynthesisFailed && !source.entryId.isNullOrBlank()) {
            retrySynthesisAndPlay(context, source)
            return
        }
        startOrResume(context, source)
    }

    fun retrySynthesisAndPlay(context: Context, source: VoiceMemoSource) {
        captureContext(context)
        val targetEntryId = source.entryId?.takeIf { it.isNotBlank() } ?: return
        synchronized(lock) {
            suppressedAutoPlayKeys.remove(source.memoKey)
            sawSynthesizingKeys.add(source.memoKey)
            retriedFinalizedAfterLiveError = false
        }
        prepareActiveSlot(source, waiting = true, loading = false)
        AudioBubbleCoordinator.activate(source.memoKey)
        val gen = synchronized(lock) { loadGeneration }
        scope.launch {
            runCatching { source.repository.api.retryVoiceMemo(source.agentId, targetEntryId) }
                .onFailure { err ->
                    val stillCurrent = synchronized(lock) {
                        gen == loadGeneration && _state.value.activeKey == source.memoKey
                    }
                    if (!stillCurrent) return@onFailure
                    _state.value = _state.value.copy(
                        waitingForSynthesis = false,
                        loadError = err.message?.takeIf { it.isNotBlank() }
                            ?: if (source.isZh) "语音合成失败" else "Voice synthesis failed"
                    )
                    AudioBubbleCoordinator.pauseActive(source.memoKey)
                }
        }
    }

    fun startOrResume(
        context: Context,
        source: VoiceMemoSource,
        forceFinalized: Boolean = false
    ) {
        captureContext(context)
        val existingPlayer: ExoPlayer?
        val sameKey: Boolean
        val curSpec: BubbleStreamSpec?
        synchronized(lock) {
            endDispatchedForPlay = false
            sameKey = currentSource?.memoKey == source.memoKey
            existingPlayer = if (sameKey) player else null
            curSpec = if (sameKey) currentStreamSpec else null
        }

        AudioBubbleCoordinator.activate(source.memoKey)

        if (source.isSynthesizing && !source.hasLiveStream && !forceFinalized) {
            synchronized(lock) { sawSynthesizingKeys.add(source.memoKey) }
            prepareActiveSlot(source, waiting = true, loading = false)
            return
        }
        if (source.isSynthesisFailed) {
            if (!source.entryId.isNullOrBlank()) {
                retrySynthesisAndPlay(context, source)
            } else {
                _state.value = _state.value.copy(
                    activeKey = source.memoKey,
                    activeAgentId = source.agentId,
                    activeEntryId = source.entryId,
                    waitingForSynthesis = false,
                    isLoading = false,
                    loadError = source.ref.resolvedAudioError
                        ?: if (source.isZh) "语音合成失败" else "Voice synthesis failed"
                )
            }
            return
        }

        val liveEndedNeedsFinalized = curSpec?.isLive == true &&
            source.hasAudioSource &&
            existingPlayer?.playbackState == Player.STATE_ENDED
        if (existingPlayer != null && !liveEndedNeedsFinalized && (!forceFinalized || curSpec?.isLive != true)) {
            synchronized(lock) { currentSource = source }
            if (existingPlayer.playbackState == Player.STATE_IDLE) {
                existingPlayer.prepare()
            }
            if (existingPlayer.playbackState == Player.STATE_ENDED ||
                (existingPlayer.duration > 0L && existingPlayer.currentPosition >= existingPlayer.duration - 150L)
            ) {
                existingPlayer.seekTo(0L)
                _state.value = _state.value.copy(positionMs = 0L)
            }
            existingPlayer.setPlaybackSpeed(speedFor(source.memoKey))
            existingPlayer.playWhenReady = true
            existingPlayer.play()
            return
        }

        loadAndPlay(context, source, forceFinalized = forceFinalized)
    }

    fun seekToFraction(
        context: Context,
        source: VoiceMemoSource,
        fraction: Float,
        startPlayback: Boolean
    ) {
        captureContext(context)
        val clamped = fraction.coerceIn(0f, 1f)
        val sameKey = synchronized(lock) { currentSource?.memoKey == source.memoKey }
        val activePlayer = if (sameKey) player else null
        val curSpec = if (sameKey) currentStreamSpec else null
        val effectiveDur = (activePlayer?.duration?.takeIf { it > 0L }
            ?: (if (sameKey) _state.value.durationMs.takeIf { it > 0L } else null)
            ?: source.estimatedFallbackMs)
        val safeEffectiveDur = effectiveDur.coerceAtLeast(0L)

        if (sameKey && safeEffectiveDur > 0L) {
            _state.value = _state.value.copy(
                positionMs = (clamped * safeEffectiveDur).toLong().coerceIn(0L, safeEffectiveDur)
            )
        }

        if (curSpec?.isLive == true) {
            if (source.hasAudioSource) {
                synchronized(lock) {
                    pendingSeekFraction = clamped
                    pendingSeekMemoKey = source.memoKey
                }
                AudioBubbleCoordinator.activate(source.memoKey)
                loadAndPlay(context, source, forceFinalized = true)
            } else {
                synchronized(lock) {
                    pendingSeekBeforeReady = clamped
                    pendingSeekMemoKey = source.memoKey
                }
                if (startPlayback) {
                    AudioBubbleCoordinator.activate(source.memoKey)
                    if (activePlayer != null) {
                        if (activePlayer.playbackState == Player.STATE_IDLE) {
                            activePlayer.prepare()
                        }
                        activePlayer.playWhenReady = true
                        activePlayer.play()
                    } else {
                        startOrResume(context, source)
                    }
                }
            }
            return
        }

        if (source.isSynthesizing) {
            synchronized(lock) {
                pendingSeekBeforeReady = clamped
                pendingSeekMemoKey = source.memoKey
                suppressedAutoPlayKeys.remove(source.memoKey)
                sawSynthesizingKeys.add(source.memoKey)
            }
            prepareActiveSlot(source, waiting = true, loading = false)
            AudioBubbleCoordinator.activate(source.memoKey)
            return
        }

        if (source.isSynthesisFailed) {
            if (!source.entryId.isNullOrBlank()) {
                synchronized(lock) {
                    pendingSeekBeforeReady = clamped
                    pendingSeekMemoKey = source.memoKey
                }
                retrySynthesisAndPlay(context, source)
            }
            return
        }

        if (activePlayer != null) {
            synchronized(lock) { endDispatchedForPlay = false }
            if (startPlayback) {
                AudioBubbleCoordinator.activate(source.memoKey)
                if (activePlayer.playbackState == Player.STATE_IDLE) {
                    activePlayer.prepare()
                }
            }
            if (activePlayer.duration > 0L) {
                val targetMs = (clamped * activePlayer.duration).toLong().coerceIn(0L, activePlayer.duration)
                synchronized(lock) { clearPendingSeekFractionLocked() }
                activePlayer.seekTo(targetMs)
                _state.value = _state.value.copy(positionMs = targetMs)
            } else {
                synchronized(lock) {
                    pendingSeekFraction = clamped
                    pendingSeekMemoKey = source.memoKey
                }
            }
            if (startPlayback) {
                activePlayer.playWhenReady = true
                activePlayer.play()
            }
        } else if (startPlayback) {
            synchronized(lock) {
                pendingSeekFraction = clamped
                pendingSeekMemoKey = source.memoKey
            }
            startOrResume(context, source)
        }
    }

    fun pauseIfActive(memoKey: String) {
        val targetPlayer = synchronized(lock) {
            val st = _state.value
            if (st.activeKey != memoKey) return
            loadGeneration += 1L
            loadJob?.cancel()
            loadJob = null
            progressJob?.cancel()
            progressJob = null
            val p = player
            if (st.isPlaying || st.waitingForSynthesis || st.isLoading || p != null) {
                _state.value = st.copy(
                    isPlaying = false,
                    isLoading = false,
                    waitingForSynthesis = false
                )
            }
            p
        }
        targetPlayer?.let { p ->
            VoiceMemoPlaybackRegistry.updateState(
                memoKey,
                false,
                _state.value.positionMs,
                _state.value.durationMs
            )
            scope.launch {
                val isCurrentPlayer = synchronized(lock) { player === p }
                if (isCurrentPlayer) {
                    p.playWhenReady = false
                    p.pause()
                }
            }
        }
    }

    fun onSourceUpdated(context: Context, source: VoiceMemoSource) {
        captureContext(context)

        // If a synthesizing memo with the same entryId finalized into a new memoKey (resolvedPath arrived),
        // rebind state and coordinator smoothly without interrupting playback.
        val reboundOldKey: String? = synchronized(lock) {
            val cur = currentSource
            if (cur != null &&
                cur.memoKey != source.memoKey &&
                !source.entryId.isNullOrBlank() &&
                cur.agentId == source.agentId &&
                cur.entryId == source.entryId &&
                cur.attachmentIndex == source.attachmentIndex
            ) {
                val old = cur.memoKey
                currentSource = source
                if (pendingSeekMemoKey == old) pendingSeekMemoKey = source.memoKey
                if (sawSynthesizingKeys.remove(old)) sawSynthesizingKeys.add(source.memoKey)
                if (suppressedAutoPlayKeys.remove(old)) suppressedAutoPlayKeys.add(source.memoKey)
                speedByKey[old]?.let { sp -> speedByKey[source.memoKey] = sp }
                _state.value = _state.value.copy(activeKey = source.memoKey)
                old
            } else {
                null
            }
        }
        if (reboundOldKey != null) {
            AudioBubbleCoordinator.rebindKey(reboundOldKey, source.memoKey)
            VoiceMemoPlaybackRegistry.rebindKey(reboundOldKey, source.memoKey)
        }

        if (source.isSynthesizing) {
            val shouldStartLive = synchronized(lock) {
                sawSynthesizingKeys.add(source.memoKey)
                val isCurrent = currentSource?.memoKey == source.memoKey
                val suppressed = source.memoKey in suppressedAutoPlayKeys
                source.hasLiveStream && !source.isUser && !suppressed && (!isCurrent || (player == null && !_state.value.isLoading))
            }
            if (shouldStartLive && AudioBubbleCoordinator.claimAutoPlayIfIdle(source.memoKey)) {
                loadAndPlay(context, source, forceFinalized = false)
            }
            return
        }

        if (source.isSynthesisFailed) {
            synchronized(lock) {
                sawSynthesizingKeys.remove(source.memoKey)
                suppressedAutoPlayKeys.remove(source.memoKey)
                if (_state.value.activeKey == source.memoKey) {
                    _state.value = _state.value.copy(
                        waitingForSynthesis = false,
                        isLoading = false,
                        loadError = source.ref.resolvedAudioError
                            ?: if (source.isZh) "语音合成失败" else "Voice synthesis failed"
                    )
                }
            }
            return
        }

        if (!source.hasAudioSource) return

        // Handle live stream transitioning to finalized audio
        val isCurrentLive = synchronized(lock) {
            currentSource?.memoKey == source.memoKey && currentStreamSpec?.isLive == true
        }
        if (isCurrentLive) {
            val queuedSeek = synchronized(lock) {
                sawSynthesizingKeys.remove(source.memoKey)
                suppressedAutoPlayKeys.remove(source.memoKey)
                val st = _state.value
                val p = player
                val q = pendingSeekBeforeReady
                pendingSeekBeforeReady = null
                val preserve = shouldPreserveLiveStreamOnFinalize(
                    isPlaying = st.isPlaying,
                    isLoading = st.isLoading,
                    hasPlayer = p != null,
                    playWhenReady = p?.playWhenReady == true,
                    playbackState = p?.playbackState ?: Player.STATE_IDLE,
                    hasQueuedSeek = q != null
                )
                if (preserve) {
                    currentSource = source
                    return@synchronized Float.NaN
                }
                q
            }
            if (queuedSeek != null && queuedSeek.isNaN()) {
                return
            }
            if (queuedSeek != null) {
                synchronized(lock) {
                    pendingSeekFraction = queuedSeek
                    pendingSeekMemoKey = source.memoKey
                }
                AudioBubbleCoordinator.activate(source.memoKey)
                loadAndPlay(context, source, forceFinalized = true)
            } else {
                releasePlayerAndClear(keepLastSpeed = true)
            }
            return
        }

        val (wasWaiting, wasSynthesizing, wasSuppressed, queuedSeek) = synchronized(lock) {
            val waiting = _state.value.activeKey == source.memoKey && _state.value.waitingForSynthesis
            val saw = sawSynthesizingKeys.remove(source.memoKey)
            val sup = suppressedAutoPlayKeys.remove(source.memoKey)
            val q = if (waiting) pendingSeekBeforeReady.also { clearPendingSeekBeforeReadyLocked() } else null
            Quad(waiting, saw, sup, q)
        }

        val claimedAutoPlay = !wasWaiting &&
            !source.isUser &&
            wasSynthesizing &&
            !wasSuppressed &&
            AudioBubbleCoordinator.claimAutoPlayIfIdle(source.memoKey)

        if (wasWaiting || claimedAutoPlay) {
            if (queuedSeek != null) {
                synchronized(lock) {
                    pendingSeekFraction = queuedSeek
                    pendingSeekMemoKey = source.memoKey
                }
            }
            if (wasWaiting) {
                AudioBubbleCoordinator.activate(source.memoKey)
            }
            loadAndPlay(context, source, forceFinalized = true)
        }
    }

    private data class Quad<A, B, C, D>(val a: A, val b: B, val c: C, val d: D)

    fun updatePlaylistSources(context: Context, agentId: String, sources: List<VoiceMemoSource>) {
        captureContext(context)
        val activeToUpdate: VoiceMemoSource? = synchronized(lock) {
            val staleKeys = playlistAgentIds.entries.filter { it.value == agentId }.map { it.key }
            staleKeys.forEach {
                playlistSources.remove(it)
                playlistAgentIds.remove(it)
            }
            sources.forEach { src ->
                playlistSources[src.memoKey] = src
                playlistAgentIds[src.memoKey] = agentId
            }
            val cur = currentSource
            if (cur != null && cur.agentId == agentId) {
                sources.firstOrNull {
                    it.memoKey == cur.memoKey ||
                        (!it.entryId.isNullOrBlank() &&
                            it.entryId == cur.entryId &&
                            it.attachmentIndex == cur.attachmentIndex)
                }
            } else {
                null
            }
        }
        if (activeToUpdate != null) {
            onSourceUpdated(context, activeToUpdate)
        }
    }

    fun stopIfAgent(agentId: String) {
        val shouldStop = synchronized(lock) {
            val staleKeys = playlistAgentIds.entries.filter { it.value == agentId }.map { it.key }
            staleKeys.forEach {
                playlistSources.remove(it)
                playlistAgentIds.remove(it)
            }
            _state.value.activeAgentId == agentId
        }
        if (shouldStop) {
            val key = _state.value.activeKey
            releasePlayerAndClear(keepLastSpeed = true)
            if (key != null) AudioBubbleCoordinator.pauseActive(key)
        }
    }

    fun stopAll() {
        val key = _state.value.activeKey
        releasePlayerAndClear(keepLastSpeed = true)
        if (key != null) AudioBubbleCoordinator.pauseActive(key)
    }

    fun clearSession() {
        val key = _state.value.activeKey
        synchronized(lock) {
            sawSynthesizingKeys.clear()
            suppressedAutoPlayKeys.clear()
            speedByKey.clear()
            playlistSources.clear()
            playlistAgentIds.clear()
        }
        releasePlayerAndClear(keepLastSpeed = false)
        if (key != null) AudioBubbleCoordinator.pauseActive(key)
    }

    internal fun attachTestPlayerForUnitTest(
        source: VoiceMemoSource,
        testPlayer: ExoPlayer,
        seekHandler: (Long) -> Unit,
        isLive: Boolean = true
    ) {
        synchronized(lock) {
            loadGeneration += 1L
            loadJob?.cancel()
            loadJob = null
            progressJob?.cancel()
            progressJob = null
            currentSource = source
            player = testPlayer
            playerListener = null
            currentSeekHandler = seekHandler
            currentStreamSpec = BubbleStreamSpec(
                uri = Uri.parse("https://localhost/test-stream"),
                headers = emptyMap(),
                isLive = isLive
            )
            _state.value = VoiceMemoEngineState(
                activeKey = source.memoKey,
                activeAgentId = source.agentId,
                activeEntryId = source.entryId,
                isPlaying = testPlayer.isPlaying,
                isLoading = false,
                waitingForSynthesis = false,
                isLiveStream = isLive,
                positionMs = testPlayer.currentPosition.coerceAtLeast(0L),
                durationMs = testPlayer.duration.takeIf { it > 0L } ?: source.estimatedFallbackMs,
                speed = 1f,
                loadError = null,
                hasPlayer = true
            )
        }
        AudioBubbleCoordinator.activate(source.memoKey)
        VoiceMemoPlaybackRegistry.register(source.memoKey, seekHandler)
        VoiceMemoPlaybackRegistry.updateState(
            source.memoKey,
            testPlayer.isPlaying,
            testPlayer.currentPosition.coerceAtLeast(0L),
            testPlayer.duration.takeIf { it > 0L } ?: source.estimatedFallbackMs
        )
        startProgressPolling(testPlayer)
    }

    internal fun resetForTest() {
        synchronized(lock) {
            loadGeneration += 1L
            loadJob?.cancel()
            loadJob = null
            progressJob?.cancel()
            progressJob = null
            player?.let { p ->
                playerListener?.let { p.removeListener(it) }
                p.release()
            }
            player = null
            playerListener = null
            currentSeekHandler?.let { h ->
                currentSource?.memoKey?.let { k -> VoiceMemoPlaybackRegistry.unregister(k, h) }
            }
            currentSeekHandler = null
            currentSource = null
            currentStreamSpec = null
            pendingSeekFraction = null
            pendingSeekBeforeReady = null
            pendingSeekMemoKey = null
            isScrubbing = false
            retriedFinalizedAfterLiveError = false
            endDispatchedForPlay = false
            sawSynthesizingKeys.clear()
            suppressedAutoPlayKeys.clear()
            speedByKey.clear()
            playlistSources.clear()
            playlistAgentIds.clear()
            appContext = null
            _state.value = VoiceMemoEngineState()
        }
    }

    internal fun currentLoadGenerationForTest(): Long = synchronized(lock) { loadGeneration }

    internal fun prepareActiveSlot(
        source: VoiceMemoSource,
        waiting: Boolean,
        loading: Boolean,
        bumpGeneration: Boolean = false
    ): Long {
        val prevPlayer: ExoPlayer?
        val prevListener: Player.Listener?
        val prevSeek: Pair<String, (Long) -> Unit>?
        val gen: Long
        synchronized(lock) {
            val switching = currentSource?.memoKey != source.memoKey
            if (switching) {
                loadGeneration += 1L
                loadJob?.cancel()
                loadJob = null
                progressJob?.cancel()
                progressJob = null
                prevPlayer = player
                prevListener = playerListener
                prevSeek = if (currentSource != null && currentSeekHandler != null) {
                    currentSource!!.memoKey to currentSeekHandler!!
                } else null
                player = null
                playerListener = null
                currentSeekHandler = null
                currentStreamSpec = null
                retriedFinalizedAfterLiveError = false
            } else {
                if (bumpGeneration) {
                    loadGeneration += 1L
                    loadJob?.cancel()
                    loadJob = null
                }
                prevPlayer = null
                prevListener = null
                prevSeek = null
            }
            gen = loadGeneration
            currentSource = source
            val safeDurationMs = source.estimatedFallbackMs.coerceAtLeast(0L)
            val activePendingFraction = if (pendingSeekMemoKey == null || pendingSeekMemoKey == source.memoKey) {
                pendingSeekBeforeReady ?: pendingSeekFraction
            } else {
                if (switching) {
                    pendingSeekBeforeReady = null
                    pendingSeekFraction = null
                    pendingSeekMemoKey = null
                }
                null
            }
            val initialPositionMs = if (activePendingFraction != null && safeDurationMs > 0L) {
                (activePendingFraction.coerceIn(0f, 1f) * safeDurationMs).toLong().coerceIn(0L, safeDurationMs)
            } else {
                0L
            }
            _state.value = VoiceMemoEngineState(
                activeKey = source.memoKey,
                activeAgentId = source.agentId,
                activeEntryId = source.entryId,
                isPlaying = false,
                isLoading = loading,
                waitingForSynthesis = waiting,
                isLiveStream = false,
                positionMs = initialPositionMs,
                durationMs = safeDurationMs,
                speed = speedByKey[source.memoKey] ?: 1f,
                loadError = null,
                hasPlayer = player != null
            )
        }
        prevSeek?.let { (k, h) -> VoiceMemoPlaybackRegistry.unregister(k, h) }
        prevPlayer?.let { p ->
            prevListener?.let { p.removeListener(it) }
            p.release()
        }
        return gen
    }

    private fun releasePlayerAndClear(keepLastSpeed: Boolean) {
        val prevPlayer: ExoPlayer?
        val prevListener: Player.Listener?
        val prevSeek: Pair<String, (Long) -> Unit>?
        synchronized(lock) {
            loadGeneration += 1L
            loadJob?.cancel()
            loadJob = null
            progressJob?.cancel()
            progressJob = null
            prevPlayer = player
            prevListener = playerListener
            prevSeek = if (currentSource != null && currentSeekHandler != null) {
                currentSource!!.memoKey to currentSeekHandler!!
            } else null
            player = null
            playerListener = null
            currentSeekHandler = null
            currentStreamSpec = null
            val oldKey = currentSource?.memoKey
            currentSource = null
            pendingSeekFraction = null
            pendingSeekBeforeReady = null
            pendingSeekMemoKey = null
            retriedFinalizedAfterLiveError = false
            endDispatchedForPlay = false
            if (!keepLastSpeed && oldKey != null) {
                speedByKey.remove(oldKey)
            }
            _state.value = VoiceMemoEngineState()
        }
        prevSeek?.let { (k, h) -> VoiceMemoPlaybackRegistry.unregister(k, h) }
        prevPlayer?.let { p ->
            prevListener?.let { p.removeListener(it) }
            p.release()
        }
    }

    private fun loadAndPlay(
        context: Context,
        source: VoiceMemoSource,
        forceFinalized: Boolean
    ) {
        captureContext(context)
        val gen = prepareActiveSlot(source, waiting = false, loading = true, bumpGeneration = true)

        val job = scope.launch {
            val appCtx = context.applicationContext ?: context
            val result = runCatching {
                resolveStreamSpec(appCtx, source, forceFinalized)
            }
            val activeSource = synchronized(lock) {
                if (gen == loadGeneration && matchesCurrentSource(source)) currentSource ?: source else null
            }
            if (activeSource == null) return@launch

            result.onFailure { err ->
                _state.value = _state.value.copy(
                    isLoading = false,
                    waitingForSynthesis = false,
                    loadError = err.message?.takeIf { it.isNotBlank() }
                        ?: if (activeSource.isZh) "语音播放失败" else "Playback failed"
                )
                AudioBubbleCoordinator.pauseActive(activeSource.memoKey)
            }.onSuccess { resolved ->
                if (resolved == null) {
                    if (activeSource.isSynthesizing && !forceFinalized) {
                        _state.value = _state.value.copy(
                            isLoading = false,
                            waitingForSynthesis = true,
                            loadError = null
                        )
                    } else {
                        _state.value = _state.value.copy(
                            isLoading = false,
                            waitingForSynthesis = false,
                            loadError = if (activeSource.isZh) "无法加载语音" else "Unable to load audio"
                        )
                        AudioBubbleCoordinator.pauseActive(activeSource.memoKey)
                    }
                    return@onSuccess
                }
                attachExoPlayer(appCtx, activeSource, resolved, gen)
            }
        }
        synchronized(lock) {
            if (gen == loadGeneration) {
                loadJob = job
            } else {
                job.cancel()
            }
        }
    }

    private suspend fun resolveStreamSpec(
        context: Context,
        source: VoiceMemoSource,
        forceFinalized: Boolean
    ): BubbleStreamSpec? {
        if (source.isSynthesizing && !forceFinalized) {
            val liveUrl = source.ref.resolvedLiveStreamUrl
            if (liveUrl.isNullOrBlank()) return null
            val spec = withContext(Dispatchers.IO) {
                source.repository.api.resolveAuthenticatedStreamSpec(liveUrl)
            } ?: return null
            return BubbleStreamSpec(
                uri = Uri.parse(spec.url),
                headers = spec.headers,
                isLive = true
            )
        }
        return if (source.hasAudioSource) {
            resolvePlaybackSpec(context, source.ref, source.agentId, source.repository)?.let { pair ->
                BubbleStreamSpec(pair.first, pair.second, isLive = false)
            }
        } else {
            val txt = source.transcript?.trim().orEmpty()
            if (txt.isEmpty()) null
            else {
                val pref = source.repository.getBotVoicePreference(source.agentId)
                val voiceId = pref?.resolvedId
                val hostKey = runCatching { source.repository.api.currentHostStorageKey() }.getOrDefault("default")
                val cachedHit = withContext(Dispatchers.IO) {
                    listOf("mp3", "wav")
                        .asSequence()
                        .map { ext -> File(context.cacheDir, buildVoiceMemoTtsCacheFileName(hostKey, source.agentId, voiceId, txt, ext)) }
                        .firstOrNull { it.exists() && it.isFile && it.length() > 0L }
                        ?.also { file ->
                            val now = System.currentTimeMillis()
                            if (now - file.lastModified() > 60_000L) {
                                runCatching { file.setLastModified(now) }
                            }
                        }
                }
                if (cachedHit != null) {
                    BubbleStreamSpec(Uri.fromFile(cachedHit), emptyMap(), isLive = false)
                } else {
                    val (bytes, mime) = source.repository.api.synthesizeSpeech(
                        text = txt,
                        voiceId = voiceId,
                        agentId = source.agentId
                    )
                    if (bytes.isEmpty()) null
                    else {
                        val ext = if (mime.contains("mpeg", true) || mime.contains("mp3", true)) "mp3" else "wav"
                        val fileName = buildVoiceMemoTtsCacheFileName(hostKey, source.agentId, voiceId, txt, ext)
                        val cachedFile = withContext(Dispatchers.IO) {
                            writeVoiceMemoTtsCacheFileAtomically(context.cacheDir, fileName, bytes).also {
                                prunePreviewAndViewerCache(context.cacheDir)
                            }
                        }
                        BubbleStreamSpec(Uri.fromFile(cachedFile), emptyMap(), isLive = false)
                    }
                }
            }
        }
    }

    private fun attachExoPlayer(
        context: Context,
        source: VoiceMemoSource,
        spec: BubbleStreamSpec,
        gen: Long
    ) {
        val oldPlayer: ExoPlayer?
        val oldListener: Player.Listener?
        val oldSeek: Pair<String, (Long) -> Unit>?
        val boundSource: VoiceMemoSource
        synchronized(lock) {
            if (gen != loadGeneration || !matchesCurrentSource(source)) return
            boundSource = currentSource ?: source
            oldPlayer = player
            oldListener = playerListener
            oldSeek = if (currentSource != null && currentSeekHandler != null) {
                currentSource!!.memoKey to currentSeekHandler!!
            } else null
        }
        oldSeek?.let { (k, h) -> VoiceMemoPlaybackRegistry.unregister(k, h) }
        oldPlayer?.let { p ->
            oldListener?.let { p.removeListener(it) }
            p.release()
        }

        val speed = speedFor(boundSource.memoKey)
        val newPlayer = createStreamingExoPlayer(
            context = context,
            uri = spec.uri,
            headers = spec.headers,
            apiService = boundSource.repository.api,
            useCache = !spec.isLive
        ).apply {
            setPlaybackSpeed(speed)
            playWhenReady = true
        }

        val listener = object : Player.Listener {
            override fun onIsPlayingChanged(playing: Boolean) {
                val key = synchronized(lock) {
                    if (player !== newPlayer) return
                    currentSource?.memoKey ?: return
                }
                _state.value = _state.value.copy(
                    isPlaying = playing,
                    isLoading = false,
                    waitingForSynthesis = false
                )
                if (playing) {
                    synchronized(lock) { endDispatchedForPlay = false }
                    AudioBubbleCoordinator.activate(key)
                    startProgressPolling(newPlayer)
                } else {
                    synchronized(lock) {
                        progressJob?.cancel()
                        progressJob = null
                    }
                }
                VoiceMemoPlaybackRegistry.updateState(
                    key,
                    playing,
                    _state.value.positionMs,
                    _state.value.durationMs
                )
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                val (key, curSrc) = synchronized(lock) {
                    if (player !== newPlayer) return
                    (currentSource?.memoKey ?: return) to (currentSource ?: return)
                }
                if (newPlayer.duration > 0L) {
                    _state.value = _state.value.copy(durationMs = newPlayer.duration)
                }
                if (playbackState == Player.STATE_READY && newPlayer.duration > 0L) {
                    val pending = synchronized(lock) { pendingSeekFraction.also { clearPendingSeekFractionLocked() } }
                    if (pending != null) {
                        val targetMs = (pending * newPlayer.duration).toLong().coerceIn(0L, newPlayer.duration)
                        newPlayer.seekTo(targetMs)
                        _state.value = _state.value.copy(positionMs = targetMs)
                    }
                }
                if (playbackState == Player.STATE_ENDED) {
                    val shouldDispatch = synchronized(lock) {
                        clearPendingSeekFractionLocked()
                        if (!endDispatchedForPlay) {
                            endDispatchedForPlay = true
                            true
                        } else {
                            false
                        }
                    }
                    newPlayer.seekTo(0L)
                    newPlayer.pause()
                    _state.value = _state.value.copy(
                        isPlaying = false,
                        positionMs = 0L
                    )
                    if (shouldDispatch) {
                        val advanced = AudioBubbleCoordinator.onPlaybackEnded(key)
                        if (!advanced && spec.isLive) {
                            releasePlayerAndClear(keepLastSpeed = true)
                        }
                    } else if (spec.isLive) {
                        releasePlayerAndClear(keepLastSpeed = true)
                    }
                }
            }

            override fun onPlayerError(error: PlaybackException) {
                val (curSrc, canRetryFinal) = synchronized(lock) {
                    if (player !== newPlayer) return
                    val src = currentSource ?: return
                    val retry = spec.isLive && src.hasAudioSource && !retriedFinalizedAfterLiveError
                    if (retry) retriedFinalizedAfterLiveError = true
                    src to retry
                }
                synchronized(lock) { clearPendingSeekFractionLocked() }
                if (canRetryFinal) {
                    loadAndPlay(context, curSrc, forceFinalized = true)
                } else {
                    _state.value = _state.value.copy(
                        isPlaying = false,
                        isLoading = false,
                        loadError = error.message ?: "Playback error"
                    )
                }
            }
        }

        val seekHandler: (Long) -> Unit = { targetMs ->
            val dur = newPlayer.duration.takeIf { it > 0L } ?: _state.value.durationMs
            val clamped = if (dur > 0L) targetMs.coerceIn(0L, dur) else targetMs.coerceAtLeast(0L)
            newPlayer.seekTo(clamped)
            _state.value = _state.value.copy(positionMs = clamped)
        }

        synchronized(lock) {
            player = newPlayer
            playerListener = listener
            currentStreamSpec = spec
            currentSeekHandler = seekHandler
            _state.value = _state.value.copy(
                isLoading = false,
                waitingForSynthesis = false,
                isLiveStream = spec.isLive,
                speed = speed,
                hasPlayer = true,
                loadError = null
            )
        }

        newPlayer.addListener(listener)
        VoiceMemoPlaybackRegistry.register(boundSource.memoKey, seekHandler)
        VoiceMemoPlaybackRegistry.updateState(
            boundSource.memoKey,
            newPlayer.isPlaying,
            newPlayer.currentPosition,
            newPlayer.duration.takeIf { it > 0L } ?: _state.value.durationMs
        )
        startProgressPolling(newPlayer)
    }

    private fun startProgressPolling(targetPlayer: ExoPlayer) {
        synchronized(lock) {
            progressJob?.cancel()
            progressJob = scope.launch {
                while (true) {
                    val activeKey = synchronized(lock) {
                        if (player === targetPlayer) currentSource?.memoKey else null
                    } ?: break
                    val dur = targetPlayer.duration.takeIf { it > 0L } ?: _state.value.durationMs
                    val pending = synchronized(lock) { pendingSeekFraction }
                    var pos = _state.value.positionMs
                    if (pending != null && targetPlayer.duration > 0L && targetPlayer.playbackState == Player.STATE_READY) {
                        val targetMs = (pending * targetPlayer.duration).toLong().coerceIn(0L, targetPlayer.duration)
                        synchronized(lock) { clearPendingSeekFractionLocked() }
                        targetPlayer.seekTo(targetMs)
                        pos = targetMs
                    } else if (!isScrubbing && pending == null) {
                        pos = targetPlayer.currentPosition.coerceAtLeast(0L)
                    }
                    _state.value = _state.value.copy(
                        positionMs = pos,
                        durationMs = dur
                    )
                    VoiceMemoPlaybackRegistry.updateState(activeKey, targetPlayer.isPlaying, pos, dur)
                    if (!targetPlayer.isPlaying) break
                    delay(80L)
                }
            }
        }
    }
}

@Composable
fun AudioWaveformBubble(
    ref: AttachmentRef,
    agentId: String,
    repository: ChatRepository,
    modifier: Modifier = Modifier,
    entryId: String? = null,
    isUser: Boolean = false,
    transcript: String? = ref.transcript,
    initialDurationMs: Long? = ref.resolvedDurationMs,
    peaks: List<Float>? = ref.peaks,
    onOpenTranscript: (() -> Unit)? = null,
    attachmentIndex: Int = 0
) {
    val context = LocalContext.current
    val density = LocalDensity.current
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()

    val hasAudioSource = !ref.resolvedPath.isNullOrBlank()
    val isSynthesizing = !hasAudioSource && ref.resolvedAudioStatus == "synthesizing"
    val isSynthesisFailed = !hasAudioSource && ref.resolvedAudioStatus == "failed"
    val hasLiveStream = !hasAudioSource && isSynthesizing && !ref.resolvedLiveStreamUrl.isNullOrBlank()
    val stableBubbleKey = remember(entryId, ref.resolvedName, transcript) {
        entryId?.takeIf { it.isNotBlank() } ?: transcript?.take(64) ?: ref.resolvedName
    }
    val seedSource = remember(entryId, ref.resolvedPath, ref.resolvedName, transcript) {
        entryId?.takeIf { it.isNotBlank() }
            ?: ref.resolvedPath?.takeIf { it.isNotBlank() }
            ?: transcript?.take(64)
            ?: ref.resolvedName
    }
    val waveformBars = remember(seedSource, peaks) {
        val provided = peaks?.takeIf { it.isNotEmpty() }?.map { it.coerceIn(0.18f, 1.0f) }
        provided ?: buildWaveformBars(seedSource)
    }
    val estimatedFallbackMs = remember(initialDurationMs, ref.resolvedDurationMs, transcript) {
        val explicit = initialDurationMs ?: ref.resolvedDurationMs ?: 0L
        if (explicit > 0L) explicit else estimateSpokenDurationMs(transcript)
    }
    val memoKey = remember(agentId, entryId, ref, transcript, estimatedFallbackMs) {
        buildVoiceMemoKey(agentId, ref, transcript, estimatedFallbackMs, entryId = entryId)
    }
    val currentSource = remember(memoKey, agentId, entryId, attachmentIndex, ref, isUser, transcript, estimatedFallbackMs, isZh, repository) {
        VoiceMemoSource(
            memoKey = memoKey,
            agentId = agentId,
            entryId = entryId,
            ref = ref,
            isUser = isUser,
            transcript = transcript,
            estimatedFallbackMs = estimatedFallbackMs,
            isZh = isZh,
            repository = repository,
            attachmentIndex = attachmentIndex
        )
    }

    // Observe only this memo's slice so 80ms progress updates never recompose inactive bubbles.
    val engineSliceFlow = remember(memoKey) { VoiceMemoPlaybackEngine.stateFor(memoKey) }
    val engineSlice by engineSliceFlow.collectAsState(
        initial = VoiceMemoPlaybackEngine.state.value.takeIf { it.activeKey == memoKey }
    )
    var rememberedSpeed by remember(memoKey) { mutableFloatStateOf(VoiceMemoPlaybackEngine.speedFor(memoKey)) }
    LaunchedEffect(engineSlice?.speed) {
        engineSlice?.speed?.let { rememberedSpeed = it }
    }

    val isPlaying = engineSlice?.isPlaying == true
    val loading = engineSlice?.isLoading == true
    val waitingForSynthesis = engineSlice?.waitingForSynthesis == true
    val hasPlayer = engineSlice?.hasPlayer == true
    val isLiveStream = engineSlice?.isLiveStream == true
    val positionMs = engineSlice?.positionMs ?: 0L
    val durationMs = engineSlice?.durationMs?.takeIf { it > 0L } ?: estimatedFallbackMs.coerceAtLeast(0L)
    val speed = engineSlice?.speed ?: rememberedSpeed
    val loadError = engineSlice?.loadError ?: if (isSynthesisFailed) {
        ref.resolvedAudioError ?: if (isZh) "语音合成失败" else "Voice synthesis failed"
    } else null

    var autoExpandedForFailure by remember(stableBubbleKey) { mutableStateOf(false) }
    var isScrubbing by remember { mutableStateOf(false) }
    var scrubFraction by remember { mutableFloatStateOf(0f) }
    var inlineTranscriptOpen by remember { mutableStateOf(false) }
    var transcriptReloadNonce by remember { mutableIntStateOf(0) }
    var transcriptCopied by remember { mutableStateOf(false) }
    var lastTappedSpanIdx by remember(memoKey) { mutableIntStateOf(-1) }
    LaunchedEffect(lastTappedSpanIdx) {
        if (lastTappedSpanIdx >= 0) {
            delay(320L)
            lastTappedSpanIdx = -1
        }
    }
    val hostKey = repository.api.currentHostStorageKey()
    val transcriptCacheKey = remember(hostKey, agentId, ref) {
        buildVoiceMemoTranscriptCacheKey(hostKey, agentId, ref)
    }
    var transcriptState by remember(transcriptCacheKey, memoKey, transcriptReloadNonce) {
        mutableStateOf(
            resolveInitialVoiceMemoTranscriptState(
                target = VoiceMemoTranscriptTarget(
                    ref = ref,
                    initialTranscript = transcript,
                    durationMs = estimatedFallbackMs
                ),
                cachedText = VoiceMemoTranscriptCache.get(transcriptCacheKey)
            )
        )
    }
    LaunchedEffect(transcriptCopied) {
        if (transcriptCopied) {
            delay(1500L)
            transcriptCopied = false
        }
    }
    LaunchedEffect(inlineTranscriptOpen, memoKey, transcriptReloadNonce) {
        if (!inlineTranscriptOpen || transcriptState !is VoiceMemoTranscriptState.Loading) return@LaunchedEffect
        val nextState = withContext(Dispatchers.IO) {
            runCatching {
                val (bytes, mime) = resolveAudioBytesForTranscription(context, ref, agentId, repository)
                    ?: throw java.io.FileNotFoundException("Audio missing")
                val res = repository.api.transcribeAudio(bytes, mime)
                val text = res.text.trim()
                if (text.isEmpty()) {
                    VoiceMemoTranscriptState.Failed(
                        if (isZh) "未能识别出语音内容" else "No speech detected in audio"
                    )
                } else {
                    VoiceMemoTranscriptCache.put(transcriptCacheKey, text)
                    VoiceMemoTranscriptState.Ready(text)
                }
            }.getOrElse { err ->
                mapTranscriptionFailure(err, isZh)
            }
        }
        transcriptState = nextState
    }
    val autoAdvanceEnabled by AudioBubbleCoordinator.autoAdvanceEnabled.collectAsState()
    val activeMemoKey by AudioBubbleCoordinator.activeMemoKey.collectAsState()
    val lastInteractedMemoKey by AudioBubbleCoordinator.lastInteractedMemoKey.collectAsState()
    val latestSource by rememberUpdatedState(currentSource)

    DisposableEffect(memoKey) {
        AudioBubbleCoordinator.register(
            memoKey = memoKey,
            onStart = { VoiceMemoPlaybackEngine.startOrResume(context, latestSource) },
            onPause = { VoiceMemoPlaybackEngine.pauseIfActive(memoKey) }
        )
        onDispose {
            VoiceMemoPlaybackEngine.setScrubbing(memoKey, false)
            AudioBubbleCoordinator.detachView(memoKey)
        }
    }

    LaunchedEffect(
        memoKey,
        hasAudioSource,
        ref.resolvedPath,
        isSynthesizing,
        hasLiveStream,
        ref.resolvedLiveStreamUrl,
        isSynthesisFailed
    ) {
        VoiceMemoPlaybackEngine.onSourceUpdated(context, currentSource)
    }

    LaunchedEffect(isSynthesisFailed, transcript, transcriptState) {
        val hasText = !transcript.isNullOrBlank() ||
            (transcriptState as? VoiceMemoTranscriptState.Ready)?.text?.isNotBlank() == true
        if (isSynthesisFailed && hasText && !autoExpandedForFailure) {
            autoExpandedForFailure = true
            inlineTranscriptOpen = true
        } else if (!isSynthesisFailed) {
            autoExpandedForFailure = false
        }
    }

    val playbackProgress = if (durationMs > 0L) {
        (positionMs.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f)
    } else 0f
    val displayProgress = if (isScrubbing) scrubFraction else playbackProgress
    val displayPosMs = if (isScrubbing && durationMs > 0L) (scrubFraction * durationMs).toLong() else positionMs
    val isPaused = hasPlayer && !isPlaying
    val isActivePlayback = isPlaying || isPaused

    Column(modifier = modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Surface(
            shape = RoundedCornerShape(26.dp),
            color = colors.bgCard,
            border = null,
            shadowElevation = 0.dp,
            tonalElevation = 0.dp,
            modifier = Modifier.fillMaxWidth()
        ) {
            Row(
                modifier = Modifier.padding(start = 9.dp, top = 9.dp, bottom = 9.dp, end = 13.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp)
            ) {
                // 38.dp transparent ghost Play button with 18.dp textPrimary icon & 0.75f press opacity
                val playInteraction = remember { MutableInteractionSource() }
                val playPressed by playInteraction.collectIsPressedAsState()
                Box(
                    modifier = Modifier
                        .size(38.dp)
                        .clip(CircleShape)
                        .alpha(if (playPressed) 0.75f else 1f)
                        .clickable(
                            interactionSource = playInteraction,
                            indication = LocalIndication.current
                        ) {
                            haptics.tick()
                            VoiceMemoPlaybackEngine.togglePlay(context, currentSource)
                        },
                    contentAlignment = Alignment.Center
                ) {
                    when {
                        loading || waitingForSynthesis -> CircularProgressIndicator(
                            color = colors.textPrimary,
                            strokeWidth = 2.dp,
                            modifier = Modifier.size(16.dp)
                        )
                        isPlaying -> Icon(
                            Icons.Rounded.Pause,
                            contentDescription = "Pause",
                            tint = colors.textPrimary,
                            modifier = Modifier.size(18.dp)
                        )
                        else -> Icon(
                            Icons.Rounded.PlayArrow,
                            contentDescription = "Play",
                            tint = colors.textPrimary,
                            modifier = Modifier.size(18.dp)
                        )
                    }
                }

                // Center waveform (`2.dp` bar / `2.dp` gap / `20.dp` visual / `44.dp` touch height)
                // textPrimary 1.0 / 0.35 bars, NO circular dot, tapMaxMs = 400ms -> VoiceMemoTranscriptSheet
                val scrubActivatePx = with(density) { 6.dp.toPx() }
                val verticalFailPx = with(density) { 10.dp.toPx() }
                val tapTravelPx = with(density) { 10.dp.toPx() }
                val showSynthesizingPlaceholder = isSynthesizing && !isPlaying && positionMs <= 0L

                Box(
                    modifier = Modifier
                        .weight(1f)
                        .height(44.dp)
                        .pointerInput(memoKey, durationMs, isActivePlayback, isLiveStream) {
                            awaitEachGesture {
                                val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Main)
                                val downPos = down.position
                                val downTime = down.uptimeMillis
                                var scrubbingHere = false
                                var failedVertical = false
                                var exceededTap = false

                                while (true) {
                                    val event = awaitPointerEvent(PointerEventPass.Main)
                                    val ch = event.changes.firstOrNull { it.id == down.id }
                                    if (ch == null || !ch.pressed) {
                                        if (scrubbingHere) {
                                            VoiceMemoPlaybackEngine.setScrubbing(memoKey, false)
                                            VoiceMemoPlaybackEngine.seekToFraction(
                                                context = context,
                                                source = latestSource,
                                                fraction = scrubFraction,
                                                startPlayback = false
                                            )
                                            isScrubbing = false
                                        } else if (ch != null && !failedVertical && !exceededTap) {
                                            val elapsed = ch.uptimeMillis - downTime
                                            val dist = (ch.position - downPos).getDistance()
                                            if (elapsed <= 400L && dist <= tapTravelPx) {
                                                haptics.tick()
                                                inlineTranscriptOpen = !inlineTranscriptOpen
                                            }
                                        }
                                        break
                                    }

                                    val dx = ch.position.x - downPos.x
                                    val dy = ch.position.y - downPos.y
                                    val dist = (ch.position - downPos).getDistance()
                                    if (dist > tapTravelPx) exceededTap = true

                                    if (!scrubbingHere) {
                                        if (abs(dy) >= verticalFailPx && abs(dy) > abs(dx)) {
                                            failedVertical = true
                                        } else if (!failedVertical && isActivePlayback && durationMs > 0L && abs(dx) >= scrubActivatePx) {
                                            scrubbingHere = true
                                            isScrubbing = true
                                            VoiceMemoPlaybackEngine.setScrubbing(memoKey, true)
                                            ch.consume()
                                            scrubFraction = (ch.position.x / size.width.coerceAtLeast(1)).coerceIn(0f, 1f)
                                        }
                                    } else {
                                        ch.consume()
                                        scrubFraction = (ch.position.x / size.width.coerceAtLeast(1)).coerceIn(0f, 1f)
                                    }
                                }
                            }
                        },
                    contentAlignment = Alignment.Center
                ) {
                    val activeBarColor = colors.textPrimary
                    val inactiveBarColor = colors.textPrimary.copy(alpha = 0.35f)
                    val synthAlphaState: State<Float>? = if (showSynthesizingPlaceholder) {
                        val pulseTransition = rememberInfiniteTransition(label = "voice_synth_pulse")
                        pulseTransition.animateFloat(
                            initialValue = 0.28f,
                            targetValue = 0.78f,
                            animationSpec = infiniteRepeatable(
                                animation = tween(durationMillis = 900, easing = FastOutSlowInEasing),
                                repeatMode = RepeatMode.Reverse
                            ),
                            label = "voice_synth_alpha"
                        )
                    } else {
                        null
                    }
                    val resampledCache = remember(waveformBars) {
                        object {
                            var count = -1
                            var bars: List<Float> = emptyList()
                        }
                    }
                    Spacer(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(20.dp)
                            .drawWithCache {
                                val totalW = size.width
                                val totalH = size.height
                                val barW = 2.dp.toPx()
                                val gap = 2.dp.toPx()
                                val step = barW + gap
                                val count = ((totalW + gap) / step).toInt().coerceIn(12, 72)
                                if (count != resampledCache.count) {
                                    resampledCache.count = count
                                    resampledCache.bars = resamplePeaks(waveformBars, count)
                                }
                                val bars = resampledCache.bars
                                val corner = CornerRadius(barW / 2f, barW / 2f)
                                val minBarH = 3.dp.toPx()
                                onDrawBehind {
                                    val synthAlpha = synthAlphaState?.value
                                    for (i in bars.indices) {
                                        val amp = bars[i]
                                        val barH = (totalH * amp).coerceAtLeast(minBarH)
                                        val x = i * step
                                        val y = (totalH - barH) * 0.5f
                                        val barFrac = (i + 0.5f) / bars.size.toFloat()
                                        val color = if (synthAlpha != null) {
                                            activeBarColor.copy(alpha = synthAlpha)
                                        } else if (barFrac <= displayProgress) {
                                            activeBarColor
                                        } else {
                                            inactiveBarColor
                                        }
                                        drawRoundRect(
                                            color = color,
                                            topLeft = Offset(x, y),
                                            size = Size(barW, barH),
                                            cornerRadius = corner
                                        )
                                    }
                                }
                            }
                    )
                }

                // Vertical VoiceMemoSpeedStack: 38.dp borderless quaternaryFill chip + 1.dp gap + footnote-1sp tertiary countdown
                val remainingMs = if (durationMs > 0L) (durationMs - displayPosMs).coerceAtLeast(0L) else 0L
                val timeLabel = when {
                    showSynthesizingPlaceholder -> tr("合成中…", "Generating…")
                    isSynthesisFailed -> "--:--"
                    durationMs > 0L -> formatDurationSeconds(remainingMs)
                    else -> formatDurationSeconds(displayPosMs)
                }
                val speedHighlighted = speed > 1f
                val speedBg by animateColorAsState(
                    targetValue = if (speedHighlighted) colors.textPrimary.copy(alpha = 0.14f) else sand.quaternaryFill,
                    animationSpec = tween(durationMillis = 160),
                    label = "speed_pill_bg"
                )
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(1.dp)
                ) {
                    Surface(
                        onClick = {
                            haptics.tick()
                            val next = when (speed) {
                                1f -> 1.5f
                                1.5f -> 2f
                                else -> 1f
                            }
                            rememberedSpeed = next
                            VoiceMemoPlaybackEngine.setSpeed(memoKey, next)
                        },
                        shape = CircleShape,
                        color = speedBg,
                        border = null,
                        modifier = Modifier.width(38.dp)
                    ) {
                        Text(
                            text = if (speed == 1.5f) "1.5×" else "${speed.toInt()}×",
                            color = colors.textPrimary,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.SemiBold,
                            textAlign = TextAlign.Center,
                            maxLines = 1,
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 3.dp)
                        )
                    }
                    Text(
                        text = timeLabel,
                        color = sand.textTertiary,
                        fontSize = if (showSynthesizingPlaceholder) 10.5.sp else 12.sp,
                        fontWeight = FontWeight.Normal,
                        style = if (showSynthesizingPlaceholder) TextStyle.Default else TextStyle(fontFeatureSettings = "tnum"),
                        maxLines = 1,
                        softWrap = false,
                        overflow = TextOverflow.Clip
                    )
                }
            }
        }

        // Inline expandable transcription directly below the voice bar (with small copy icon)
        AnimatedVisibility(
            visible = inlineTranscriptOpen,
            enter = expandVertically(
                expandFrom = Alignment.Top,
                animationSpec = tween(durationMillis = 200, easing = FastOutSlowInEasing)
            ) + fadeIn(tween(durationMillis = 180)),
            exit = shrinkVertically(
                shrinkTowards = Alignment.Top,
                animationSpec = tween(durationMillis = 160)
            ) + fadeOut(tween(durationMillis = 130))
        ) {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = colors.bgSurface2.copy(alpha = 0.72f),
                border = null,
                shadowElevation = 0.dp,
                tonalElevation = 0.dp,
                modifier = Modifier.fillMaxWidth()
            ) {
                when (val st = transcriptState) {
                    is VoiceMemoTranscriptState.Loading -> {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp)
                        ) {
                            CircularProgressIndicator(
                                color = colors.textMuted,
                                strokeWidth = 1.6.dp,
                                modifier = Modifier.size(13.dp)
                            )
                            Text(
                                text = tr("正在转文字…", "Transcribing…"),
                                color = colors.textMuted,
                                fontSize = 12.5.sp
                            )
                        }
                    }
                    is VoiceMemoTranscriptState.Ready -> {
                        val seekSpans = remember(st.text) { buildTranscriptSeekSpans(st.text) }
                        val isHighlightActive = isActivePlayback || displayProgress > 0f
                        val activeSpanIdx = if (seekSpans.isNotEmpty() && isHighlightActive) {
                            resolveActiveSeekSpanIndex(seekSpans, displayProgress)
                        } else {
                            -1
                        }
                        var textLayoutResult by remember(st.text) { mutableStateOf<TextLayoutResult?>(null) }
                        val touchSlopPx = LocalViewConfiguration.current.touchSlop
                        val trailingSlopPx = with(density) { 24.dp.toPx() }
                        val suppressBubbleLongPress = LocalSuppressBubbleLongPress.current
                        val selectionToolbarActiveRef = remember(st.text) { object { var value: Boolean = false } }
                        val baseContextMenuProvider = LocalTextContextMenuToolbarProvider.current
                        val baseTextToolbar = LocalTextToolbar.current
                        val trackingContextMenuProvider = remember(baseContextMenuProvider, selectionToolbarActiveRef) {
                            baseContextMenuProvider?.let { delegate ->
                                object : TextContextMenuProvider {
                                    override suspend fun showTextContextMenu(dataProvider: TextContextMenuDataProvider) {
                                        selectionToolbarActiveRef.value = true
                                        try {
                                            delegate.showTextContextMenu(dataProvider)
                                        } finally {
                                            selectionToolbarActiveRef.value = false
                                        }
                                    }
                                }
                            }
                        }
                        val annotated = remember(st.text, seekSpans, activeSpanIdx, lastTappedSpanIdx, colors.textPrimary, colors.textSecondary) {
                            buildAnnotatedString {
                                append(st.text)
                                if (activeSpanIdx in seekSpans.indices) {
                                    val cur = seekSpans[activeSpanIdx]
                                    if (cur.startCharIndex > 0) {
                                        addStyle(
                                            SpanStyle(
                                                color = colors.textPrimary,
                                                fontWeight = FontWeight.Medium
                                            ),
                                            start = 0,
                                            end = cur.startCharIndex
                                        )
                                    }
                                    addStyle(
                                        SpanStyle(
                                            color = colors.textPrimary,
                                            fontWeight = FontWeight.SemiBold,
                                            background = colors.textPrimary.copy(alpha = 0.10f)
                                        ),
                                        start = cur.startCharIndex,
                                        end = cur.endCharIndex
                                    )
                                    if (cur.endCharIndex < st.text.length) {
                                        addStyle(
                                            SpanStyle(
                                                color = colors.textSecondary,
                                                fontWeight = FontWeight.Normal
                                            ),
                                            start = cur.endCharIndex,
                                            end = st.text.length
                                        )
                                    }
                                } else {
                                    addStyle(
                                        SpanStyle(color = colors.textPrimary),
                                        start = 0,
                                        end = st.text.length
                                    )
                                    if (lastTappedSpanIdx in seekSpans.indices) {
                                        val tapped = seekSpans[lastTappedSpanIdx]
                                        addStyle(
                                            SpanStyle(
                                                background = colors.textPrimary.copy(alpha = 0.10f)
                                            ),
                                            start = tapped.startCharIndex,
                                            end = tapped.endCharIndex
                                        )
                                    }
                                }
                            }
                        }
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(start = 12.dp, end = 6.dp, top = 8.dp, bottom = 8.dp),
                            verticalAlignment = Alignment.Top,
                            horizontalArrangement = Arrangement.spacedBy(4.dp)
                        ) {
                            Box(modifier = Modifier.weight(1f)) {
                                val selectableContent: @Composable () -> Unit = {
                                    SelectionContainer(modifier = Modifier.fillMaxWidth()) {
                                        Text(
                                            text = annotated,
                                            fontSize = 13.5.sp,
                                            lineHeight = 19.sp,
                                            onTextLayout = { textLayoutResult = it },
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .pointerInput(st.text, seekSpans) {
                                                    awaitEachGesture {
                                                        val down = awaitFirstDown(
                                                            requireUnconsumed = false,
                                                            pass = PointerEventPass.Main
                                                        )
                                                        val hadActiveSelectionAtDown =
                                                            selectionToolbarActiveRef.value ||
                                                                baseTextToolbar.status == TextToolbarStatus.Shown
                                                        val downPos = down.position
                                                        val downTime = down.uptimeMillis
                                                        var movedTooFar = false
                                                        suppressBubbleLongPress?.value = true
                                                        try {
                                                            while (true) {
                                                                val event = awaitPointerEvent(PointerEventPass.Main)
                                                                val ch = event.changes.firstOrNull { it.id == down.id }
                                                                if (ch == null || !ch.pressed) {
                                                                    if (ch != null && !movedTooFar && !ch.isConsumed) {
                                                                        val elapsed = ch.uptimeMillis - downTime
                                                                        val dist = (ch.position - downPos).getDistance()
                                                                        val layout = textLayoutResult
                                                                        if (elapsed <= 350L &&
                                                                            dist <= touchSlopPx &&
                                                                            layout != null &&
                                                                            seekSpans.isNotEmpty() &&
                                                                            st.text.isNotEmpty()
                                                                        ) {
                                                                            if (hadActiveSelectionAtDown) {
                                                                                ch.consume()
                                                                            } else {
                                                                                val line = layout.getLineForVerticalPosition(ch.position.y)
                                                                                if (ch.position.x <= layout.getLineRight(line) + trailingSlopPx) {
                                                                                    val charOffset = layout.getOffsetForPosition(ch.position)
                                                                                        .coerceIn(0, st.text.length - 1)
                                                                                    val spanIdx = resolveSeekSpanIndexForCharOffset(seekSpans, charOffset)
                                                                                    if (spanIdx in seekSpans.indices) {
                                                                                        ch.consume()
                                                                                        haptics.tick()
                                                                                        lastTappedSpanIdx = spanIdx
                                                                                        VoiceMemoPlaybackEngine.seekToFraction(
                                                                                            context = context,
                                                                                            source = latestSource,
                                                                                            fraction = seekSpans[spanIdx].startFraction,
                                                                                            startPlayback = true
                                                                                        )
                                                                                    }
                                                                                }
                                                                            }
                                                                        }
                                                                    }
                                                                    break
                                                                }
                                                                if ((ch.position - downPos).getDistance() > touchSlopPx) {
                                                                    movedTooFar = true
                                                                }
                                                            }
                                                        } finally {
                                                            suppressBubbleLongPress?.value = false
                                                        }
                                                    }
                                                }
                                        )
                                    }
                                }
                                if (trackingContextMenuProvider != null) {
                                    CompositionLocalProvider(
                                        LocalTextContextMenuToolbarProvider provides trackingContextMenuProvider,
                                        content = selectableContent
                                    )
                                } else {
                                    selectableContent()
                                }
                            }
                            Box(
                                modifier = Modifier
                                    .size(28.dp)
                                    .clip(CircleShape)
                                    .clickable {
                                        copyToClipboard(context, st.text)
                                        haptics.confirm()
                                        transcriptCopied = true
                                        Toast.makeText(
                                            context,
                                            if (isZh) "已复制" else "Copied",
                                            Toast.LENGTH_SHORT
                                        ).show()
                                    },
                                contentAlignment = Alignment.Center
                            ) {
                                Icon(
                                    imageVector = if (transcriptCopied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                                    contentDescription = tr("复制转写文本", "Copy transcript"),
                                    tint = if (transcriptCopied) colors.textPrimary else colors.textSecondary,
                                    modifier = Modifier.size(15.dp)
                                )
                            }
                        }
                    }
                    is VoiceMemoTranscriptState.Gone -> {
                        Text(
                            text = tr("语音文件已不可用", "Audio file unavailable"),
                            color = colors.textMuted,
                            fontSize = 12.5.sp,
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 12.dp, vertical = 9.dp)
                        )
                    }
                    is VoiceMemoTranscriptState.Failed -> {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(start = 12.dp, end = 6.dp, top = 7.dp, bottom = 7.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            Text(
                                text = st.message,
                                color = colors.textMuted,
                                fontSize = 12.5.sp,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f)
                            )
                            Box(
                                modifier = Modifier
                                    .size(28.dp)
                                    .clip(CircleShape)
                                    .clickable {
                                        haptics.tick()
                                        transcriptReloadNonce++
                                    },
                                contentAlignment = Alignment.Center
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Refresh,
                                    contentDescription = tr("重试", "Retry"),
                                    tint = colors.textSecondary,
                                    modifier = Modifier.size(15.dp)
                                )
                            }
                        }
                    }
                }
            }
        }

        // Auto-play next compact monochrome chip ONLY on active / playing / last-interacted voice memo
        val showAutoAdvanceChip = isPlaying || activeMemoKey == memoKey || (isPaused && lastInteractedMemoKey == memoKey)
        if (showAutoAdvanceChip) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 4.dp),
                horizontalArrangement = Arrangement.End
            ) {
                Surface(
                    onClick = {
                        haptics.tick()
                        val enabledNow = AudioBubbleCoordinator.toggleAutoAdvance()
                        if (enabledNow && !isPlaying) {
                            VoiceMemoPlaybackEngine.startOrResume(context, currentSource)
                        }
                    },
                    shape = RoundedCornerShape(999.dp),
                    color = if (autoAdvanceEnabled) colors.textPrimary else colors.bgSurface2
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(3.dp)
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.PlaylistPlay,
                            contentDescription = null,
                            tint = if (autoAdvanceEnabled) colors.bgCard else colors.textSecondary,
                            modifier = Modifier.size(13.dp)
                        )
                        Text(
                            text = if (autoAdvanceEnabled) {
                                tr("自动连播 · 开", "Auto-play · On")
                            } else {
                                tr("自动连播", "Auto-play")
                            },
                            color = if (autoAdvanceEnabled) colors.bgCard else colors.textSecondary,
                            fontSize = 11.sp,
                            fontWeight = FontWeight.Medium
                        )
                    }
                }
            }
        }

        // Inline FailureNotice + Retry
        if (!loadError.isNullOrBlank()) {
            Row(
                modifier = Modifier
                    .padding(horizontal = 10.dp)
                    .clickable {
                        haptics.tick()
                        if (isSynthesisFailed && !entryId.isNullOrBlank()) {
                            VoiceMemoPlaybackEngine.retrySynthesisAndPlay(context, currentSource)
                        } else {
                            VoiceMemoPlaybackEngine.startOrResume(context, currentSource)
                        }
                    },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(5.dp)
            ) {
                Icon(
                    imageVector = Icons.Rounded.ErrorOutline,
                    contentDescription = null,
                    tint = colors.danger,
                    modifier = Modifier.size(13.dp)
                )
                Text(
                    text = loadError.orEmpty(),
                    color = colors.danger,
                    fontSize = 11.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false)
                )
                Icon(
                    imageVector = Icons.Rounded.Refresh,
                    contentDescription = tr("重试", "Retry"),
                    tint = colors.danger,
                    modifier = Modifier.size(13.dp)
                )
                Text(
                    text = tr("重试", "Retry"),
                    color = colors.danger,
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.SemiBold
                )
            }
        }
    }
}
