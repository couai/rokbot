package dev.rokbot.app.ui.chat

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
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.RokBotSandTokens
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotMotion
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.util.LinkedHashMap
import kotlin.math.abs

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
    private val _autoAdvanceEnabled = MutableStateFlow(false)
    val autoAdvanceEnabled: StateFlow<Boolean> = _autoAdvanceEnabled.asStateFlow()
    private val _activeMemoKey = MutableStateFlow<String?>(null)
    val activeMemoKey: StateFlow<String?> = _activeMemoKey.asStateFlow()
    private val _lastInteractedMemoKey = MutableStateFlow<String?>(null)
    val lastInteractedMemoKey: StateFlow<String?> = _lastInteractedMemoKey.asStateFlow()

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

    fun activate(memoKey: String) {
        val previousPause: (() -> Unit)? = synchronized(lock) {
            if (pendingAutoStartKey != memoKey) {
                pendingAutoStartKey = null
            }
            val prevKey = activeKey
            val pause = if (prevKey != null && prevKey != memoKey) entries[prevKey]?.onPause else null
            activeKey = memoKey
            _activeMemoKey.value = memoKey
            _lastInteractedMemoKey.value = memoKey
            pause
        }
        previousPause?.invoke()
    }

    fun pauseActive(memoKey: String? = null) {
        val pause: (() -> Unit)? = synchronized(lock) {
            pendingAutoStartKey = null
            val key = activeKey ?: return@synchronized null
            if (memoKey != null && key != memoKey) return@synchronized null
            activeKey = null
            _activeMemoKey.value = null
            entries[key]?.onPause
        }
        pause?.invoke()
    }

    fun onPlaybackEnded(memoKey: String): Boolean {
        var nextAction: (() -> Unit)? = null
        var scrollTargetEntryId: String? = null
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
                    pendingAutoStartKey = nextKey
                    activeKey = nextKey
                    _activeMemoKey.value = nextKey
                    _lastInteractedMemoKey.value = nextKey
                    scrollTargetEntryId = playlistEntryByKey[nextKey]
                }
            }
        }
        if (nextAction != null) {
            nextAction?.invoke()
            return true
        }
        if (!scrollTargetEntryId.isNullOrBlank()) {
            scrollToEntryCallback?.invoke(scrollTargetEntryId!!)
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
    onOpenTranscript: (() -> Unit)? = null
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
        onOpenTranscript = onOpenTranscript
    )
}

private data class BubbleStreamSpec(
    val uri: Uri,
    val headers: Map<String, String>,
    val isLive: Boolean
)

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
    onOpenTranscript: (() -> Unit)? = null
) {
    val context = LocalContext.current
    val density = LocalDensity.current
    val colors = RokBotPalette
    val sand = RokBotSandTokens
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val scope = rememberCoroutineScope()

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

    var streamSpec by remember(stableBubbleKey) { mutableStateOf<BubbleStreamSpec?>(null) }
    var loading by remember(stableBubbleKey) { mutableStateOf(false) }
    var loadError by remember(stableBubbleKey) { mutableStateOf<String?>(null) }
    var retriedFinalizedAfterLiveError by remember(stableBubbleKey) { mutableStateOf(false) }
    var waitingForSynthesis by remember(stableBubbleKey) { mutableStateOf(false) }
    var sawSynthesizing by remember(stableBubbleKey) { mutableStateOf(isSynthesizing) }
    var suppressedAutoPlay by remember(stableBubbleKey) { mutableStateOf(false) }
    var pendingSeekBeforeReady by remember(stableBubbleKey) { mutableStateOf<Float?>(null) }
    var autoExpandedForFailure by remember(stableBubbleKey) { mutableStateOf(false) }
    var isPlaying by remember { mutableStateOf(false) }
    var positionMs by remember { mutableLongStateOf(0L) }
    var durationMs by remember(stableBubbleKey) {
        mutableLongStateOf(estimatedFallbackMs.coerceAtLeast(0L))
    }
    var speed by remember { mutableFloatStateOf(1f) }
    var playerInstance by remember { mutableStateOf<ExoPlayer?>(null) }
    LaunchedEffect(estimatedFallbackMs) {
        val playerDur = playerInstance?.duration ?: 0L
        if (estimatedFallbackMs > 0L && playerDur <= 0L && (durationMs <= 0L || (!isPlaying && streamSpec?.isLive != true))) {
            durationMs = estimatedFallbackMs
        }
    }
    var isScrubbing by remember { mutableStateOf(false) }
    var scrubFraction by remember { mutableFloatStateOf(0f) }
    var inlineTranscriptOpen by remember { mutableStateOf(false) }
    var transcriptReloadNonce by remember { mutableIntStateOf(0) }
    var transcriptCopied by remember { mutableStateOf(false) }
    var endDispatchedForPlay by remember { mutableStateOf(false) }
    val memoKey = remember(agentId, entryId, ref, transcript, estimatedFallbackMs) {
        buildVoiceMemoKey(agentId, ref, transcript, estimatedFallbackMs, entryId = entryId)
    }
    val pendingSeekFractionRef = remember(memoKey) { object { var value: Float? = null } }
    var lastTappedSpanIdx by remember(memoKey) { mutableIntStateOf(-1) }
    LaunchedEffect(lastTappedSpanIdx) {
        if (lastTappedSpanIdx >= 0) {
            delay(320L)
            lastTappedSpanIdx = -1
        }
    }
    val transcriptCacheKey = remember(agentId, ref) {
        "$agentId:${ref.resolvedPath ?: ref.resolvedName}"
    }
    var transcriptState by remember(memoKey, transcriptReloadNonce) {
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
    LaunchedEffect(transcriptState) {
        val ready = transcriptState as? VoiceMemoTranscriptState.Ready
        if (ready != null && durationMs <= 0L) {
            durationMs = estimateSpokenDurationMs(ready.text)
        }
    }
    val autoAdvanceEnabled by AudioBubbleCoordinator.autoAdvanceEnabled.collectAsState()
    val activeMemoKey by AudioBubbleCoordinator.activeMemoKey.collectAsState()
    val lastInteractedMemoKey by AudioBubbleCoordinator.lastInteractedMemoKey.collectAsState()
    val latestPlayerInstance by rememberUpdatedState(playerInstance)
    val latestLoading by rememberUpdatedState(loading)
    val latestIsSynthesizing by rememberUpdatedState(isSynthesizing)
    val latestHasLiveStream by rememberUpdatedState(hasLiveStream)
    val latestStreamSpec by rememberUpdatedState(streamSpec)
    val latestIsSynthesisFailed by rememberUpdatedState(isSynthesisFailed)
    val latestWaitingForSynthesis by rememberUpdatedState(waitingForSynthesis)
    val latestRef by rememberUpdatedState(ref)

    fun retrySynthesisAndPlay() {
        val targetEntryId = entryId?.takeIf { it.isNotBlank() } ?: return
        loadError = null
        suppressedAutoPlay = false
        retriedFinalizedAfterLiveError = false
        waitingForSynthesis = true
        AudioBubbleCoordinator.activate(memoKey)
        scope.launch {
            runCatching { repository.api.retryVoiceMemo(agentId, targetEntryId) }
                .onFailure { err ->
                    waitingForSynthesis = false
                    AudioBubbleCoordinator.pauseActive(memoKey)
                    loadError = err.message?.takeIf { it.isNotBlank() }
                        ?: if (isZh) "语音合成失败" else "Voice synthesis failed"
                }
        }
    }

    suspend fun loadOrSynthesizeAudio(forceFinalized: Boolean = false) {
        if (latestIsSynthesizing && !forceFinalized) {
            val liveUrl = latestRef.resolvedLiveStreamUrl
            if (liveUrl.isNullOrBlank()) {
                loadError = null
                waitingForSynthesis = true
                AudioBubbleCoordinator.activate(memoKey)
                return
            }
            loading = true
            loadError = null
            try {
                val spec = withContext(Dispatchers.IO) {
                    repository.api.resolveAuthenticatedStreamSpec(liveUrl)
                }
                if (spec == null) {
                    waitingForSynthesis = true
                } else {
                    streamSpec = BubbleStreamSpec(
                        uri = Uri.parse(spec.url),
                        headers = spec.headers,
                        isLive = true
                    )
                }
            } catch (e: Throwable) {
                loadError = e.message?.takeIf { it.isNotBlank() } ?: if (isZh) "语音播放失败" else "Playback failed"
            } finally {
                loading = false
            }
            return
        }
        if (latestIsSynthesisFailed) {
            if (!entryId.isNullOrBlank()) {
                retrySynthesisAndPlay()
            } else {
                loadError = latestRef.resolvedAudioError
                    ?: if (isZh) "语音合成失败" else "Voice synthesis failed"
            }
            return
        }
        loading = true
        loadError = null
        try {
            val resolved: BubbleStreamSpec? = if (!latestRef.resolvedPath.isNullOrBlank()) {
                resolvePlaybackSpec(context, latestRef, agentId, repository)?.let { pair ->
                    BubbleStreamSpec(pair.first, pair.second, isLive = false)
                }
            } else {
                val txt = transcript?.trim().orEmpty()
                if (txt.isEmpty()) null
                else {
                    val pref = repository.getBotVoicePreference(agentId)
                    val (bytes, mime) = repository.api.synthesizeSpeech(
                        text = txt,
                        voiceId = pref?.resolvedId,
                        agentId = agentId
                    )
                    if (bytes.isEmpty()) null
                    else {
                        val ext = if (mime.contains("mpeg", true) || mime.contains("mp3", true)) "mp3" else "wav"
                        val cachedFile = withContext(Dispatchers.IO) {
                            File(context.cacheDir, "voice_memo_${txt.hashCode()}.$ext").apply {
                                writeBytes(bytes)
                            }
                        }
                        BubbleStreamSpec(Uri.fromFile(cachedFile), emptyMap(), isLive = false)
                    }
                }
            }
            if (resolved == null) {
                loadError = if (isZh) "无法加载语音" else "Unable to load audio"
            } else {
                streamSpec = resolved
            }
        } catch (e: Throwable) {
            loadError = e.message?.takeIf { it.isNotBlank() } ?: if (isZh) "语音播放失败" else "Playback failed"
        } finally {
            loading = false
        }
    }

    fun startOrResumePlayback() {
        endDispatchedForPlay = false
        AudioBubbleCoordinator.activate(memoKey)
        if (latestIsSynthesizing && !latestHasLiveStream) {
            loadError = null
            waitingForSynthesis = true
            return
        }
        if (latestIsSynthesisFailed) {
            if (!entryId.isNullOrBlank()) {
                retrySynthesisAndPlay()
            } else {
                loadError = latestRef.resolvedAudioError
                    ?: if (isZh) "语音合成失败" else "Voice synthesis failed"
            }
            return
        }
        val p = latestPlayerInstance
        if (p != null) {
            if (p.playbackState == Player.STATE_IDLE) {
                p.prepare()
            }
            if (p.playbackState == Player.STATE_ENDED || (p.duration > 0L && p.currentPosition >= p.duration - 150L)) {
                p.seekTo(0L)
                positionMs = 0L
            }
            p.playWhenReady = true
            p.play()
        } else if (!latestLoading) {
            scope.launch { loadOrSynthesizeAudio() }
        }
    }

    fun seekToFractionAndPlay(targetFraction: Float) {
        val clamped = targetFraction.coerceIn(0f, 1f)
        val effectiveDur = (latestPlayerInstance?.duration?.takeIf { it > 0L } ?: durationMs).coerceAtLeast(0L)
        if (effectiveDur > 0L) {
            positionMs = (clamped * effectiveDur).toLong().coerceIn(0L, effectiveDur)
        }
        if (latestStreamSpec?.isLive == true) {
            if (!latestRef.resolvedPath.isNullOrBlank()) {
                pendingSeekFractionRef.value = clamped
                streamSpec = null
                AudioBubbleCoordinator.activate(memoKey)
                scope.launch { loadOrSynthesizeAudio(forceFinalized = true) }
            } else {
                pendingSeekBeforeReady = clamped
            }
            return
        }
        if (latestIsSynthesizing) {
            pendingSeekBeforeReady = clamped
            suppressedAutoPlay = false
            waitingForSynthesis = true
            AudioBubbleCoordinator.activate(memoKey)
            return
        }
        if (latestIsSynthesisFailed) {
            if (!entryId.isNullOrBlank()) {
                pendingSeekBeforeReady = clamped
                retrySynthesisAndPlay()
            }
            return
        }
        val p = latestPlayerInstance
        if (p != null) {
            endDispatchedForPlay = false
            AudioBubbleCoordinator.activate(memoKey)
            if (p.playbackState == Player.STATE_IDLE) {
                p.prepare()
            }
            if (p.duration > 0L) {
                val targetMs = (clamped * p.duration).toLong().coerceIn(0L, p.duration)
                pendingSeekFractionRef.value = null
                p.seekTo(targetMs)
                positionMs = targetMs
            } else {
                pendingSeekFractionRef.value = clamped
            }
            p.playWhenReady = true
            p.play()
        } else {
            pendingSeekFractionRef.value = clamped
            startOrResumePlayback()
        }
    }
    val latestSeekToFraction by rememberUpdatedState(::seekToFractionAndPlay)

    DisposableEffect(memoKey) {
        AudioBubbleCoordinator.register(
            memoKey = memoKey,
            onStart = { startOrResumePlayback() },
            onPause = {
                waitingForSynthesis = false
                latestPlayerInstance?.let { p ->
                    if (p.isPlaying) p.pause()
                }
            }
        )
        onDispose {
            AudioBubbleCoordinator.unregister(memoKey)
        }
    }

    LaunchedEffect(
        hasAudioSource,
        ref.resolvedPath,
        isSynthesizing,
        hasLiveStream,
        ref.resolvedLiveStreamUrl,
        isSynthesisFailed,
        waitingForSynthesis
    ) {
        if (isSynthesizing) {
            sawSynthesizing = true
            if (hasLiveStream && !isUser && streamSpec == null && !loading && !suppressedAutoPlay && AudioBubbleCoordinator.claimAutoPlayIfIdle(memoKey)) {
                loadOrSynthesizeAudio()
                if (streamSpec == null) {
                    AudioBubbleCoordinator.pauseActive(memoKey)
                }
            }
            return@LaunchedEffect
        }
        if (isSynthesisFailed) {
            sawSynthesizing = false
            suppressedAutoPlay = false
            return@LaunchedEffect
        }
        if (!hasAudioSource) return@LaunchedEffect

        if (streamSpec?.isLive == true) {
            sawSynthesizing = false
            suppressedAutoPlay = false
            waitingForSynthesis = false
            if (isPlaying) {
                return@LaunchedEffect
            }
            streamSpec = null
            val queuedSeek = pendingSeekBeforeReady
            if (queuedSeek != null) {
                pendingSeekFractionRef.value = queuedSeek
                pendingSeekBeforeReady = null
                AudioBubbleCoordinator.activate(memoKey)
                loadOrSynthesizeAudio(forceFinalized = true)
            }
            return@LaunchedEffect
        }

        val wasSynthesizing = sawSynthesizing
        sawSynthesizing = false
        val wasSuppressed = suppressedAutoPlay
        suppressedAutoPlay = false

        val claimedAutoPlay = !waitingForSynthesis &&
            !isUser &&
            wasSynthesizing &&
            !wasSuppressed &&
            AudioBubbleCoordinator.claimAutoPlayIfIdle(memoKey)

        if (waitingForSynthesis || claimedAutoPlay) {
            val queuedSeek = pendingSeekBeforeReady
            if (queuedSeek != null) {
                pendingSeekFractionRef.value = queuedSeek
                pendingSeekBeforeReady = null
            }
            loading = true
            val wasWaiting = waitingForSynthesis
            if (wasWaiting) {
                AudioBubbleCoordinator.activate(memoKey)
            }
            try {
                loadOrSynthesizeAudio(forceFinalized = true)
                if (streamSpec == null) {
                    AudioBubbleCoordinator.pauseActive(memoKey)
                }
            } finally {
                if (wasWaiting) {
                    waitingForSynthesis = false
                }
            }
        }
    }

    LaunchedEffect(isSynthesisFailed, isSynthesizing, ref.resolvedAudioError) {
        if (isSynthesisFailed) {
            waitingForSynthesis = false
            loadError = ref.resolvedAudioError
                ?: if (isZh) "语音合成失败" else "Voice synthesis failed"
        } else if (isSynthesizing) {
            loadError = null
        }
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

    DisposableEffect(streamSpec) {
        val spec = streamSpec
        if (spec == null) {
            onDispose {}
        } else {
            AudioBubbleCoordinator.activate(memoKey)
            val player = createStreamingExoPlayer(
                context = context,
                uri = spec.uri,
                headers = spec.headers,
                useCache = !spec.isLive
            ).apply {
                setPlaybackSpeed(speed)
                playWhenReady = true
            }
            val listener = object : Player.Listener {
                override fun onIsPlayingChanged(playing: Boolean) {
                    isPlaying = playing
                    if (playing) {
                        endDispatchedForPlay = false
                        AudioBubbleCoordinator.activate(memoKey)
                    }
                }

                override fun onPlaybackStateChanged(playbackState: Int) {
                    if (player.duration > 0) durationMs = player.duration
                    if (playbackState == Player.STATE_READY && player.duration > 0L) {
                        val pending = pendingSeekFractionRef.value
                        if (pending != null) {
                            val targetMs = (pending * player.duration).toLong().coerceIn(0L, player.duration)
                            pendingSeekFractionRef.value = null
                            player.seekTo(targetMs)
                            positionMs = targetMs
                        }
                    }
                    if (playbackState == Player.STATE_ENDED) {
                        isPlaying = false
                        pendingSeekFractionRef.value = null
                        player.seekTo(0)
                        player.pause()
                        positionMs = 0L
                        if (!endDispatchedForPlay) {
                            endDispatchedForPlay = true
                            AudioBubbleCoordinator.onPlaybackEnded(memoKey)
                        }
                        if (spec.isLive) {
                            streamSpec = null
                        }
                    }
                }

                override fun onPlayerError(error: PlaybackException) {
                    isPlaying = false
                    pendingSeekFractionRef.value = null
                    if (spec.isLive && !latestRef.resolvedPath.isNullOrBlank() && !retriedFinalizedAfterLiveError) {
                        retriedFinalizedAfterLiveError = true
                        streamSpec = null
                        scope.launch { loadOrSynthesizeAudio(forceFinalized = true) }
                    } else {
                        loadError = error.message ?: "Playback error"
                    }
                }
            }
            player.addListener(listener)
            playerInstance = player
            val seekHandler: (Long) -> Unit = { targetMs ->
                val dur = player.duration.takeIf { it > 0L } ?: durationMs
                val clamped = if (dur > 0L) targetMs.coerceIn(0L, dur) else targetMs.coerceAtLeast(0L)
                player.seekTo(clamped)
                positionMs = clamped
            }
            VoiceMemoPlaybackRegistry.register(memoKey, seekHandler)
            VoiceMemoPlaybackRegistry.updateState(
                memoKey,
                player.isPlaying,
                player.currentPosition,
                player.duration.takeIf { it > 0L } ?: durationMs
            )
            onDispose {
                VoiceMemoPlaybackRegistry.unregister(memoKey, seekHandler)
                player.removeListener(listener)
                player.release()
                playerInstance = null
            }
        }
    }

    LaunchedEffect(playerInstance, isPlaying, memoKey) {
        val player = playerInstance ?: return@LaunchedEffect
        while (true) {
            if (player.duration > 0) durationMs = player.duration
            val pending = pendingSeekFractionRef.value
            if (pending != null && player.duration > 0L && player.playbackState == Player.STATE_READY) {
                val targetMs = (pending * player.duration).toLong().coerceIn(0L, player.duration)
                pendingSeekFractionRef.value = null
                player.seekTo(targetMs)
                positionMs = targetMs
            } else if (!isScrubbing && pending == null) {
                positionMs = player.currentPosition.coerceAtLeast(0L)
            }
            VoiceMemoPlaybackRegistry.updateState(memoKey, player.isPlaying, positionMs, durationMs)
            if (!isPlaying) break
            delay(80L)
        }
    }

    val playbackProgress = if (durationMs > 0L) {
        (positionMs.toFloat() / durationMs.toFloat()).coerceIn(0f, 1f)
    } else 0f
    val displayProgress = if (isScrubbing) scrubFraction else playbackProgress
    val displayPosMs = if (isScrubbing && durationMs > 0L) (scrubFraction * durationMs).toLong() else positionMs
    val isPaused = playerInstance != null && !isPlaying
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
                            val p = playerInstance
                            if (p != null && p.isPlaying) {
                                p.pause()
                                AudioBubbleCoordinator.pauseActive(memoKey)
                            } else if (waitingForSynthesis) {
                                suppressedAutoPlay = true
                                waitingForSynthesis = false
                                AudioBubbleCoordinator.pauseActive(memoKey)
                            } else if (isSynthesizing && !hasLiveStream) {
                                loadError = null
                                suppressedAutoPlay = false
                                waitingForSynthesis = true
                                AudioBubbleCoordinator.activate(memoKey)
                            } else if (isSynthesisFailed && !entryId.isNullOrBlank()) {
                                retrySynthesisAndPlay()
                            } else {
                                startOrResumePlayback()
                            }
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
                        .pointerInput(playerInstance, durationMs, isActivePlayback) {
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
                                            pendingSeekFractionRef.value = null
                                            val player = playerInstance
                                            if (player != null && durationMs > 0L) {
                                                val target = (scrubFraction * durationMs).toLong()
                                                player.seekTo(target)
                                                positionMs = target
                                            }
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
                    val synthBarAlpha = if (showSynthesizingPlaceholder) {
                        val pulseTransition = rememberInfiniteTransition(label = "voice_synth_pulse")
                        val alpha by pulseTransition.animateFloat(
                            initialValue = 0.28f,
                            targetValue = 0.78f,
                            animationSpec = infiniteRepeatable(
                                animation = tween(durationMillis = 900, easing = FastOutSlowInEasing),
                                repeatMode = RepeatMode.Reverse
                            ),
                            label = "voice_synth_alpha"
                        )
                        alpha
                    } else {
                        1f
                    }
                    var cachedBarCount = -1
                    var cachedBars: List<Float> = emptyList()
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
                                if (count != cachedBarCount) {
                                    cachedBarCount = count
                                    cachedBars = resamplePeaks(waveformBars, count)
                                }
                                val bars = cachedBars
                                val corner = CornerRadius(barW / 2f, barW / 2f)
                                val minBarH = 3.dp.toPx()
                                onDrawBehind {
                                    for (i in bars.indices) {
                                        val amp = bars[i]
                                        val barH = (totalH * amp).coerceAtLeast(minBarH)
                                        val x = i * step
                                        val y = (totalH - barH) * 0.5f
                                        val barFrac = (i + 0.5f) / bars.size.toFloat()
                                        val color = if (showSynthesizingPlaceholder) {
                                            colors.textPrimary.copy(alpha = synthBarAlpha)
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
                            speed = next
                            playerInstance?.setPlaybackSpeed(next)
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
                                                                                        latestSeekToFraction(seekSpans[spanIdx].startFraction)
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
                            startOrResumePlayback()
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
                            retrySynthesisAndPlay()
                        } else {
                            scope.launch { loadOrSynthesizeAudio() }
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
