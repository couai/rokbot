package dev.rokbot.app.ui.chat

import android.net.Uri
import android.util.Base64
import android.widget.Toast
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.KeyboardArrowRight
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.VoiceCallRecord
import dev.rokbot.app.data.model.VoiceCallTurn
import java.util.concurrent.ConcurrentHashMap
import dev.rokbot.app.data.remote.HostHttpException
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.ui.components.LocalBotTint
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.TimeFormatter
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.FileOutputStream

/**
 * Collapses identical consecutive turns (notably duplicate assistant greetings) while
 * preserving chronological order of distinct turns.
 */
internal fun dedupeConsecutiveVoiceTurns(turns: List<VoiceCallTurn>): List<VoiceCallTurn> {
    if (turns.size <= 1) return turns
    val out = ArrayList<VoiceCallTurn>(turns.size)
    for (turn in turns) {
        val normSpeaker = if (turn.speaker.equals("user", ignoreCase = true)) "user" else "assistant"
        val normText = turn.text.trim()
        val prev = out.lastOrNull()
        val prevSpeaker = prev?.let { if (it.speaker.equals("user", ignoreCase = true)) "user" else "assistant" }
        val prevText = prev?.text?.trim()
        if (prev != null && prevSpeaker == normSpeaker && prevText == normText && normText.isNotEmpty()) {
            continue
        }
        out.add(turn)
    }
    return out
}

/**
 * In-transcript summary pill for a completed voice call (`NormalizedChatItem.VoiceCallReceipt`).
 * Compact centered `VoiceCallReceiptBubble` (`waveform` + summary + `· duration`, `12.dp` radius).
 * Tapping opens [VoiceCallTranscriptSheet] with per-turn playable audio replay.
 */
@Composable
fun VoiceCallReceiptCard(
    item: NormalizedChatItem.VoiceCallReceipt,
    onOpenSheet: () -> Unit,
    modifier: Modifier = Modifier
) {
    VoiceCallReceiptBubble(item = item, onOpenSheet = onOpenSheet, modifier = modifier)
}

@Composable
fun VoiceCallReceiptBubble(
    item: NormalizedChatItem.VoiceCallReceipt,
    onOpenSheet: () -> Unit,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val cardInteraction = remember { MutableInteractionSource() }
    val cardPressed by cardInteraction.collectIsPressedAsState()

    val uniqueTurns = remember(item.turns) { dedupeConsecutiveVoiceTurns(item.turns) }
    val (summaryLabel, durationText) = remember(item.summary, uniqueTurns, item.durationMs, isZh) {
        formatVoiceCallReceiptLabel(
            rawSummary = item.summary,
            firstTurnText = uniqueTurns.firstOrNull { it.text.isNotBlank() }?.text,
            durationMs = item.durationMs,
            isZh = isZh
        )
    }

    Box(
        modifier = modifier.fillMaxWidth(),
        contentAlignment = Alignment.Center
    ) {
        Surface(
            onClick = {
                haptics.lightClick()
                onOpenSheet()
            },
            interactionSource = cardInteraction,
            shape = RoundedCornerShape(12.dp),
            color = if (cardPressed) colors.bgSurface2.copy(alpha = 0.72f) else Color.Transparent,
            border = null,
            shadowElevation = 0.dp,
            tonalElevation = 0.dp,
            modifier = Modifier
                .widthIn(max = 320.dp)
                .alpha(if (cardPressed) 0.70f else 1f)
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 8.dp, vertical = 5.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp)
            ) {
                Icon(
                    imageVector = Icons.Rounded.GraphicEq,
                    contentDescription = null,
                    tint = colors.textSecondary,
                    modifier = Modifier.size(13.dp)
                )
                Text(
                    text = summaryLabel,
                    color = colors.textSecondary,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Normal,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
                if (durationText.isNotBlank()) {
                    Text(
                        text = "· $durationText",
                        color = colors.textMuted,
                        fontSize = 13.sp,
                        style = TextStyle(fontFeatureSettings = "tnum"),
                        maxLines = 1
                    )
                }
            }
        }
    }
}

private enum class TurnReplayState { IDLE, LOADING, PLAYING, ERROR }

private val voiceCallDetailCache = ConcurrentHashMap<String, VoiceCallRecord>()

internal fun buildVoiceCallDetailCacheKey(hostKey: String, agentId: String, callId: String): String {
    val cleanHost = hostKey.trim().ifEmpty { "default" }
    return "$cleanHost|$agentId|$callId"
}

internal fun clearVoiceCallDetailCache() {
    voiceCallDetailCache.clear()
}

internal fun putVoiceCallDetailCacheForTest(hostKey: String, agentId: String, callId: String, record: VoiceCallRecord) {
    voiceCallDetailCache[buildVoiceCallDetailCacheKey(hostKey, agentId, callId)] = record
}

internal fun getVoiceCallDetailCacheForTest(hostKey: String, agentId: String, callId: String): VoiceCallRecord? =
    voiceCallDetailCache[buildVoiceCallDetailCacheKey(hostKey, agentId, callId)]

/**
 * Playable Voice Call transcript bottom sheet:
 *  - Shows every recorded turn (`user` / `assistant`) as a selectable bubble
 *  - Lazily fetches full call turns via `POST /api/getVoiceCall` for Legacy Host summary-only receipts
 *  - Adjacent 36dp circular Play / Stop / Loading / Error replay button calling `POST /local/voice/replay`
 *  - Header `"Play Full Call"` sequential playback mode
 *  - Single active `ExoPlayer` guarded by monotonic `requestSeq` token
 */
@Composable
fun VoiceCallTranscriptSheet(
    agentId: String,
    agentName: String,
    receipt: NormalizedChatItem.VoiceCallReceipt,
    repository: ChatRepository,
    onDismiss: () -> Unit
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val botTint = LocalBotTint.current
    val accent = if (botTint.enabled) botTint.strong else colors.blueAccent

    val hostKey = runCatching { repository.api.currentHostStorageKey() }.getOrDefault("default")
    val cacheKey = remember(hostKey, agentId, receipt.callId) {
        buildVoiceCallDetailCacheKey(hostKey, agentId, receipt.callId)
    }
    var fetchedRecord by remember(cacheKey) { mutableStateOf(voiceCallDetailCache[cacheKey]) }
    var isLoadingTurns by remember(cacheKey) { mutableStateOf(false) }

    LaunchedEffect(cacheKey) {
        val currentTurnsCount = fetchedRecord?.turns?.takeIf { it.size > receipt.turns.size }?.size ?: receipt.turns.size
        val needsFetch = receipt.callId.isNotBlank() &&
            (receipt.turnCount == null || receipt.turnCount > 0) &&
            (currentTurnsCount == 0 || (receipt.turnCount != null && currentTurnsCount < receipt.turnCount))
        if (!needsFetch) return@LaunchedEffect
        voiceCallDetailCache[cacheKey]?.let {
            fetchedRecord = it
            return@LaunchedEffect
        }
        isLoadingTurns = true
        val loaded = runCatching { repository.api.getVoiceCall(agentId, receipt.callId) }.getOrNull()
        if (loaded != null && loaded.turns.isNotEmpty()) {
            voiceCallDetailCache[cacheKey] = loaded
            fetchedRecord = loaded
        }
        isLoadingTurns = false
    }

    val mergedTurns = remember(receipt.turns, fetchedRecord) {
        val fetched = fetchedRecord?.turns
        if (fetched != null && fetched.size > receipt.turns.size) fetched else receipt.turns
    }
    val activeTurns = remember(mergedTurns) { dedupeConsecutiveVoiceTurns(mergedTurns) }
    val effectiveDurationMs = if (receipt.durationMs > 0L) receipt.durationMs else (fetchedRecord?.durationMs ?: 0L)
    val effectiveStartedAtMs = if (receipt.startedAtMs > 0L) receipt.startedAtMs else (fetchedRecord?.startedAtMs ?: 0L)
    val effectiveSummary = receipt.summary ?: fetchedRecord?.summary

    var activeTurnIdx by remember { mutableIntStateOf(-1) }
    var activeState by remember { mutableStateOf(TurnReplayState.IDLE) }
    var errorTurnIdx by remember { mutableIntStateOf(-1) }
    var playingFullCall by remember { mutableStateOf(false) }
    var playbackSpeed by remember { mutableFloatStateOf(1f) }

    val requestSeqRef = remember { mutableIntStateOf(0) }
    val playerRef = remember { mutableStateOf<ExoPlayer?>(null) }
    val tempFileRef = remember { mutableStateOf<File?>(null) }

    fun stopPlayback(resetFullCall: Boolean = true) {
        requestSeqRef.intValue += 1
        runCatching { playerRef.value?.stop() }
        runCatching { playerRef.value?.release() }
        playerRef.value = null
        runCatching { tempFileRef.value?.delete() }
        tempFileRef.value = null
        activeTurnIdx = -1
        activeState = TurnReplayState.IDLE
        if (resetFullCall) playingFullCall = false
    }

    DisposableEffect(Unit) {
        onDispose { stopPlayback(resetFullCall = true) }
    }

    fun playTurn(idx: Int, sequential: Boolean) {
        val turn = activeTurns.getOrNull(idx) ?: run {
            stopPlayback(resetFullCall = true)
            return
        }
        if (turn.text.isBlank()) {
            if (sequential && idx + 1 < activeTurns.size) {
                playTurn(idx + 1, sequential = true)
            } else {
                stopPlayback(resetFullCall = true)
            }
            return
        }

        // Tapping active turn stops playback
        if (!sequential && activeTurnIdx == idx && (activeState == TurnReplayState.PLAYING || activeState == TurnReplayState.LOADING)) {
            stopPlayback(resetFullCall = true)
            return
        }

        stopPlayback(resetFullCall = !sequential)
        playingFullCall = sequential
        val seq = requestSeqRef.intValue
        activeTurnIdx = idx
        activeState = TurnReplayState.LOADING
        if (errorTurnIdx == idx) errorTurnIdx = -1

        scope.launch {
            var tempFile: File? = null
            var createdPlayer: ExoPlayer? = null
            try {
                val pref = repository.getBotVoicePreference(agentId)
                val speaker = if (turn.speaker.equals("user", ignoreCase = true)) "user" else "assistant"
                val callIdOpt = receipt.callId.takeIf { it.isNotBlank() }

                val streamResult = repository.api.createVoiceReplayStreamSpec(
                    agentId = agentId,
                    speaker = speaker,
                    text = turn.text,
                    voiceId = pref?.resolvedId,
                    speed = pref?.speed,
                    callId = callIdOpt
                )
                if (requestSeqRef.intValue != seq) return@launch

                val uriAndHeaders: Pair<Uri, Map<String, String>> = if (streamResult != null) {
                    Uri.parse(streamResult.first.url) to streamResult.first.headers
                } else {
                    val resp = repository.api.replayVoiceTurn(
                        agentId = agentId,
                        speaker = speaker,
                        text = turn.text,
                        voiceId = pref?.resolvedId,
                        speed = pref?.speed,
                        callId = callIdOpt
                    )
                    if (requestSeqRef.intValue != seq) return@launch
                    var audioBytes: ByteArray? = resp.resolvedAudioBase64?.let { Base64.decode(it, Base64.DEFAULT) }
                    var resolvedMime = resp.mimeType

                    // Prefer real rokbot-tts MP3 synthesis for assistant turns if replay returned fallback WAV
                    if (speaker == "assistant" && !resolvedMime.contains("mpeg", ignoreCase = true) && !resolvedMime.contains("mp3", ignoreCase = true)) {
                        runCatching {
                            repository.api.synthesizeSpeech(
                                text = turn.text,
                                voiceId = pref?.resolvedId,
                                agentId = agentId
                            )
                        }.onSuccess { (speechBytes, speechMime) ->
                            if (speechBytes.isNotEmpty() && (speechMime.contains("mpeg", ignoreCase = true) || speechMime.contains("mp3", ignoreCase = true))) {
                                audioBytes = speechBytes
                                resolvedMime = speechMime
                            }
                        }
                    }
                    if (requestSeqRef.intValue != seq) return@launch
                    val finalBytes = audioBytes
                    if (finalBytes == null || finalBytes.isEmpty()) {
                        throw IllegalStateException(if (isZh) "音频内容为空" else "Empty replay audio")
                    }

                    val ext = if (resolvedMime.contains("mpeg", ignoreCase = true) || resolvedMime.contains("mp3", ignoreCase = true)) {
                        "mp3"
                    } else {
                        "wav"
                    }
                    val file = withContext(Dispatchers.IO) {
                        File(context.cacheDir, "voice_replay_${receipt.callId.hashCode()}_${idx}_${System.currentTimeMillis()}.$ext").also { f ->
                            FileOutputStream(f).use { it.write(finalBytes) }
                        }
                    }
                    tempFile = file
                    if (requestSeqRef.intValue != seq) {
                        runCatching { file.delete() }
                        tempFile = null
                        return@launch
                    }
                    Uri.fromFile(file) to emptyMap()
                }

                // ExoPlayer must be instantiated and accessed on the Main thread.
                val exo = createStreamingExoPlayer(
                    context = context,
                    uri = uriAndHeaders.first,
                    headers = uriAndHeaders.second,
                    useCache = false
                )
                createdPlayer = exo
                if (requestSeqRef.intValue != seq) {
                    runCatching { exo.release() }
                    runCatching { tempFile?.delete() }
                    tempFile = null
                    return@launch
                }

                val capturedTempFile = tempFile
                exo.addListener(object : Player.Listener {
                    override fun onIsPlayingChanged(isPlaying: Boolean) {
                        if (isPlaying && requestSeqRef.intValue == seq && playerRef.value === exo) {
                            activeState = TurnReplayState.PLAYING
                        }
                    }

                    override fun onPlaybackStateChanged(playbackState: Int) {
                        if (playbackState == Player.STATE_READY && requestSeqRef.intValue == seq && playerRef.value === exo) {
                            activeState = TurnReplayState.PLAYING
                        } else if (playbackState == Player.STATE_ENDED) {
                            runCatching { exo.release() }
                            runCatching { capturedTempFile?.delete() }
                            if (playerRef.value === exo) playerRef.value = null
                            if (tempFileRef.value === capturedTempFile) tempFileRef.value = null
                            if (requestSeqRef.intValue != seq) return
                            if (playingFullCall && idx + 1 < activeTurns.size) {
                                playTurn(idx + 1, sequential = true)
                            } else {
                                activeTurnIdx = -1
                                activeState = TurnReplayState.IDLE
                                playingFullCall = false
                            }
                        }
                    }

                    override fun onPlayerError(error: PlaybackException) {
                        runCatching { exo.release() }
                        runCatching { capturedTempFile?.delete() }
                        if (playerRef.value === exo) playerRef.value = null
                        if (tempFileRef.value === capturedTempFile) tempFileRef.value = null
                        if (requestSeqRef.intValue != seq) return
                        errorTurnIdx = idx
                        activeTurnIdx = -1
                        activeState = TurnReplayState.IDLE
                        haptics.reject()
                        Toast.makeText(
                            context,
                            error.message ?: if (isZh) "语音回放失败" else "Replay failed",
                            Toast.LENGTH_SHORT
                        ).show()
                        if (playingFullCall && idx + 1 < activeTurns.size) {
                            scope.launch {
                                delay(350L)
                                if (requestSeqRef.intValue == seq && playingFullCall) {
                                    playTurn(idx + 1, sequential = true)
                                }
                            }
                        } else {
                            playingFullCall = false
                        }
                        scope.launch {
                            delay(3000L)
                            if (errorTurnIdx == idx) errorTurnIdx = -1
                        }
                    }
                })

                playerRef.value = exo
                tempFileRef.value = capturedTempFile
                exo.setPlaybackSpeed(playbackSpeed)
                exo.playWhenReady = true
                exo.play()
            } catch (e: Throwable) {
                runCatching { createdPlayer?.release() }
                runCatching { tempFile?.delete() }
                if (e is CancellationException) return@launch
                if (requestSeqRef.intValue != seq) return@launch
                val is404 = (e as? HostHttpException)?.statusCode == 404
                errorTurnIdx = idx
                activeTurnIdx = -1
                activeState = TurnReplayState.IDLE
                haptics.reject()
                val msg = when {
                    is404 && turn.speaker.equals("user", ignoreCase = true) ->
                        if (isZh) "该条用户原声缓存已过期" else "User audio cache expired"
                    is404 ->
                        if (isZh) "语音缓存已过期" else "Audio cache expired"
                    else -> e.message ?: if (isZh) "语音回放失败" else "Replay failed"
                }
                Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()

                if (playingFullCall && idx + 1 < activeTurns.size) {
                    // Skip unavailable turn in full-call mode and advance to the next turn
                    delay(350L)
                    if (requestSeqRef.intValue == seq && playingFullCall) {
                        playTurn(idx + 1, sequential = true)
                    }
                } else {
                    playingFullCall = false
                }

                // Auto-reset error indicator after 3s
                scope.launch {
                    delay(3000L)
                    if (errorTurnIdx == idx) errorTurnIdx = -1
                }
            }
        }
    }

    ModalBottomSheet(
        onDismissRequest = {
            stopPlayback(resetFullCall = true)
            onDismiss()
        },
        containerColor = colors.bgHeader,
        shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 580.dp)
                .navigationBarsPadding()
                .padding(horizontal = 16.dp)
        ) {
            // Sheet Header
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(bottom = 10.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = tr("语音通话记录", "Voice call transcript"),
                        color = colors.textPrimary,
                        fontSize = 18.sp,
                        fontWeight = FontWeight.Bold
                    )
                    val meta = buildList {
                        add(formatVoiceCallDuration(effectiveDurationMs, isZh))
                        if (effectiveStartedAtMs > 0L) {
                            add(TimeFormatter.formatSeparatorTimestamp(effectiveStartedAtMs, isZh))
                        }
                        if (activeTurns.isNotEmpty()) {
                            add(if (isZh) "${activeTurns.size} 条对话" else "${activeTurns.size} turns")
                        }
                    }.joinToString(" · ")
                    Text(
                        text = meta,
                        color = colors.textSecondary,
                        fontSize = 12.5.sp,
                        style = TextStyle(fontFeatureSettings = "tnum")
                    )
                }

                if (activeTurns.isNotEmpty()) {
                    val speedInteraction = remember { MutableInteractionSource() }
                    val speedPressed by speedInteraction.collectIsPressedAsState()
                    Surface(
                        onClick = {
                            haptics.lightClick()
                            val next = when (playbackSpeed) {
                                1f -> 1.25f
                                1.25f -> 1.5f
                                1.5f -> 2f
                                else -> 1f
                            }
                            playbackSpeed = next
                            playerRef.value?.let { exo ->
                                runCatching { exo.setPlaybackSpeed(next) }
                            }
                        },
                        interactionSource = speedInteraction,
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = colors.bgSurface2,
                        border = BorderStroke(RokBotSize.border, colors.border),
                        modifier = Modifier.alpha(if (speedPressed) 0.70f else 1f)
                    ) {
                        val speedLabel = when (playbackSpeed) {
                            1.25f -> "1.25×"
                            1.5f -> "1.5×"
                            2f -> "2×"
                            else -> "1×"
                        }
                        Text(
                            text = speedLabel,
                            color = colors.textPrimary,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            style = TextStyle(fontFeatureSettings = "tnum"),
                            modifier = Modifier.padding(horizontal = 10.dp, vertical = 6.dp)
                        )
                    }
                    Spacer(Modifier.width(6.dp))
                    val fullCallInteraction = remember { MutableInteractionSource() }
                    val fullCallPressed by fullCallInteraction.collectIsPressedAsState()
                    Surface(
                        onClick = {
                            haptics.lightClick()
                            if (playingFullCall) {
                                stopPlayback(resetFullCall = true)
                            } else {
                                playTurn(0, sequential = true)
                            }
                        },
                        interactionSource = fullCallInteraction,
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = if (playingFullCall) colors.danger.copy(alpha = 0.14f) else accent,
                        border = if (playingFullCall) BorderStroke(RokBotSize.border, colors.danger.copy(alpha = 0.5f)) else null,
                        modifier = Modifier.alpha(if (fullCallPressed) 0.70f else 1f)
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 12.dp, vertical = 7.dp),
                            verticalAlignment = Alignment.CenterVertically
                        ) {
                            Icon(
                                imageVector = if (playingFullCall) Icons.Rounded.Stop else Icons.Rounded.PlayArrow,
                                contentDescription = null,
                                tint = if (playingFullCall) colors.danger else if (botTint.enabled) botTint.onSolid else Color.White,
                                modifier = Modifier.size(16.dp)
                            )
                            Spacer(Modifier.width(4.dp))
                            Text(
                                text = if (playingFullCall) tr("停止播放", "Stop") else tr("播放全程", "Play Full Call"),
                                color = if (playingFullCall) colors.danger else if (botTint.enabled) botTint.onSolid else Color.White,
                                fontSize = 12.5.sp,
                                fontWeight = FontWeight.SemiBold
                            )
                        }
                    }
                }
            }

            HorizontalDivider(thickness = RokBotSize.divider, color = colors.border)

            if (isLoadingTurns && activeTurns.isEmpty()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 36.dp, horizontal = 12.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp)
                    ) {
                        CircularProgressIndicator(
                            modifier = Modifier.size(16.dp),
                            strokeWidth = 2.dp,
                            color = colors.textSecondary
                        )
                        Text(
                            text = tr("正在加载通话记录…", "Loading transcript…"),
                            color = colors.textMuted,
                            fontSize = 14.sp
                        )
                    }
                }
            } else if (activeTurns.isEmpty()) {
                val fallbackSummary = effectiveSummary?.trim()?.takeIf { s ->
                    s.isNotBlank() && !s.startsWith("Voice call (", ignoreCase = true)
                }
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(vertical = 36.dp, horizontal = 12.dp),
                    contentAlignment = Alignment.Center
                ) {
                    Text(
                        text = fallbackSummary ?: tr("本次通话未记录对话文本", "No transcript turns recorded for this call"),
                        color = if (fallbackSummary != null) colors.textSecondary else colors.textMuted,
                        fontSize = 14.sp
                    )
                }
            } else {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f, fill = false),
                    contentPadding = PaddingValues(vertical = 12.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp)
                ) {
                    itemsIndexed(
                        items = activeTurns,
                        key = { idx, t -> t.id.ifBlank { "turn_$idx" } }
                    ) { idx, turn ->
                        val state = when {
                            activeTurnIdx == idx -> activeState
                            errorTurnIdx == idx -> TurnReplayState.ERROR
                            else -> TurnReplayState.IDLE
                        }
                        CallTurnBubbleRow(
                            turn = turn,
                            agentName = agentName,
                            replayState = state,
                            onToggleReplay = {
                                haptics.lightClick()
                                playTurn(idx, sequential = false)
                            }
                        )
                    }
                }
            }
            Spacer(Modifier.height(12.dp))
        }
    }
}

@Composable
private fun CallTurnBubbleRow(
    turn: VoiceCallTurn,
    agentName: String,
    replayState: TurnReplayState,
    onToggleReplay: () -> Unit
) {
    val colors = RokBotPalette
    val botTint = LocalBotTint.current
    val isUser = turn.speaker.equals("user", ignoreCase = true)
    val bubbleBg = when {
        isUser && botTint.enabled -> botTint.strong
        isUser -> colors.userBubble
        else -> colors.bgCard
    }
    val bubbleInk = when {
        isUser && botTint.enabled -> botTint.onSolid
        isUser -> colors.userBubbleText
        else -> colors.textPrimary
    }

    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = if (isUser) Arrangement.End else Arrangement.Start,
        verticalAlignment = Alignment.CenterVertically
    ) {
        if (isUser) {
            TurnReplayButton(state = replayState, onClick = onToggleReplay)
            Spacer(Modifier.width(8.dp))
        }

        Column(
            horizontalAlignment = if (isUser) Alignment.End else Alignment.Start,
            modifier = Modifier.weight(1f, fill = false)
        ) {
            Text(
                text = if (isUser) tr("你", "You") else agentName.ifBlank { "Bot" },
                color = colors.textMuted,
                fontSize = 11.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.padding(horizontal = 4.dp, vertical = 2.dp)
            )
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = bubbleBg,
                border = if (isUser) null else BorderStroke(RokBotSize.border, colors.border),
                modifier = Modifier.widthIn(max = 270.dp)
            ) {
                SelectionContainer {
                    Text(
                        text = turn.text,
                        color = bubbleInk,
                        fontSize = 14.5.sp,
                        lineHeight = 20.sp,
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp)
                    )
                }
            }
        }

        if (!isUser) {
            Spacer(Modifier.width(8.dp))
            TurnReplayButton(state = replayState, onClick = onToggleReplay)
        }
    }
}

@Composable
private fun TurnReplayButton(
    state: TurnReplayState,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val playingColor = Color(0xFF10A37F)
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val bgColor = when (state) {
        TurnReplayState.PLAYING -> playingColor.copy(alpha = 0.16f)
        TurnReplayState.ERROR -> colors.danger.copy(alpha = 0.14f)
        else -> colors.bgCard
    }
    val borderColor = when (state) {
        TurnReplayState.PLAYING -> playingColor
        TurnReplayState.ERROR -> colors.danger
        else -> colors.border
    }

    Surface(
        onClick = onClick,
        enabled = state != TurnReplayState.LOADING,
        interactionSource = interaction,
        shape = CircleShape,
        color = bgColor,
        border = BorderStroke(if (state == TurnReplayState.PLAYING || state == TurnReplayState.ERROR) 1.2.dp else RokBotSize.border, borderColor),
        modifier = Modifier
            .size(36.dp)
            .alpha(if (pressed) 0.70f else 1f)
    ) {
        Box(contentAlignment = Alignment.Center) {
            when (state) {
                TurnReplayState.LOADING -> {
                    CircularProgressIndicator(
                        modifier = Modifier.size(15.dp),
                        strokeWidth = 2.dp,
                        color = colors.textSecondary
                    )
                }
                TurnReplayState.PLAYING -> {
                    Icon(
                        imageVector = Icons.Rounded.Stop,
                        contentDescription = tr("停止", "Stop"),
                        tint = playingColor,
                        modifier = Modifier.size(18.dp)
                    )
                }
                TurnReplayState.ERROR -> {
                    Icon(
                        imageVector = Icons.Rounded.ErrorOutline,
                        contentDescription = tr("回放失败", "Replay error"),
                        tint = colors.danger,
                        modifier = Modifier.size(18.dp)
                    )
                }
                TurnReplayState.IDLE -> {
                    Icon(
                        imageVector = Icons.Rounded.PlayArrow,
                        contentDescription = tr("播放语音", "Play audio"),
                        tint = colors.textPrimary,
                        modifier = Modifier.size(18.dp)
                    )
                }
            }
        }
    }
}

@Suppress("UNUSED_PARAMETER")
internal fun formatVoiceCallReceiptLabel(
    rawSummary: String?,
    firstTurnText: String?,
    durationMs: Long,
    isZh: Boolean
): Pair<String, String> {
    if (durationMs <= 0L) {
        return (if (isZh) "语音通话未接通" else "Voice chat failed") to ""
    }
    val label = if (isZh) "语音通话" else "Voice chat"
    return label to formatVoiceCallDurationClock(durationMs)
}

internal fun formatVoiceCallDurationClock(durationMs: Long): String {
    if (durationMs <= 0L) return ""
    val totalSec = (durationMs / 1000L).coerceAtLeast(1L)
    val hrs = totalSec / 3600L
    val min = (totalSec % 3600L) / 60L
    val sec = totalSec % 60L
    return if (hrs > 0L) {
        "%d:%02d:%02d".format(hrs, min, sec)
    } else {
        "%02d:%02d".format(min, sec)
    }
}

fun formatVoiceCallDuration(durationMs: Long, isZh: Boolean): String {
    if (durationMs <= 0L) return if (isZh) "未接通" else "Not connected"
    val totalSec = (durationMs / 1000L).coerceAtLeast(1L)
    val min = totalSec / 60L
    val sec = totalSec % 60L
    return when {
        min > 0L && isZh -> "${min}分${sec}秒"
        min > 0L -> "${min}m ${sec}s"
        isZh -> "${sec}秒"
        else -> "${sec}s"
    }
}
