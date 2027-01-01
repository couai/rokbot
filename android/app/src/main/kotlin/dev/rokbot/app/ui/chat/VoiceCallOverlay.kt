package dev.rokbot.app.ui.chat

import android.Manifest
import android.annotation.SuppressLint
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFocusRequest
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaCodec
import android.media.MediaExtractor
import android.media.MediaFormat
import android.media.MediaPlayer
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.provider.Settings
import android.util.Base64
import android.widget.Toast
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.detectVerticalDragGestures
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.Send
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.scale
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.platform.LocalDensity
import androidx.core.content.ContextCompat
import dev.rokbot.app.CoilImageAuthPolicy
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.VoiceCallTurn
import dev.rokbot.app.data.model.VoiceOption
import dev.rokbot.app.data.model.VoiceOptionsResponse
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.components.AgentAvatar
import dev.rokbot.app.ui.components.BotLivingState
import dev.rokbot.app.ui.components.LocalBackSwipeLock
import dev.rokbot.app.ui.components.LocalBotTint
import dev.rokbot.app.ui.components.SquircleShape
import dev.rokbot.app.ui.components.SquircleSheetShape
import dev.rokbot.app.ui.components.dampedFloatSpring
import dev.rokbot.app.ui.components.rememberRokBotHaptics
import dev.rokbot.app.ui.components.rokBotPressScale
import dev.rokbot.app.ui.components.rokBotSoftShadow
import dev.rokbot.app.ui.theme.LocalIsChinese
import dev.rokbot.app.ui.theme.RokBotPalette
import dev.rokbot.app.ui.theme.tr
import dev.rokbot.design.tokens.RokBotMotion
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.design.tokens.glassStroke
import dev.rokbot.design.tokens.glassSurface
import dev.rokbot.nativeapp.GatewayEndpointRouter
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.VoiceCallService
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import kotlinx.serialization.json.*
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import java.io.File
import java.io.FileOutputStream
import java.net.URI
import java.util.Locale
import java.util.UUID
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong
import kotlin.coroutines.resume
import kotlin.math.PI
import kotlin.math.abs
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin
import kotlin.math.sqrt

const val VOICE_SHEET_ENTER_MS = 320
const val VOICE_SHEET_EXIT_MS = 260
const val VOICE_SAMPLE_RATE_HZ = 24_000
const val VOICE_VAD_SILENCE_MS = 1500L

enum class VoiceVadPacing(
    val id: String,
    val silenceMs: Long?,
    val zhLabel: String,
    val enLabel: String
) {
    FAST("fast", 900L, "快 0.9s", "Fast 0.9s"),
    NORMAL("normal", 1500L, "标准 1.5s", "Standard 1.5s"),
    LONG("long", 2400L, "长句 2.4s", "Long 2.4s"),
    MANUAL("manual", null, "手动发送", "Manual");

    companion object {
        fun fromId(raw: String?): VoiceVadPacing =
            values().firstOrNull { it.id == raw } ?: NORMAL
    }
}
const val VOICE_MIC_WATCHDOG_MS = 3_000L
val VOICE_ISLAND_HEIGHT_DP = 76.dp
const val VOICE_RUBBER_BAND_STIFFNESS = 300f
const val VOICE_RUBBER_BAND_DAMPING = 30f

internal val VoiceRubberBandSpring = spring<Float>(
    dampingRatio = VOICE_RUBBER_BAND_DAMPING / (2f * sqrt(VOICE_RUBBER_BAND_STIFFNESS)),
    stiffness = VOICE_RUBBER_BAND_STIFFNESS
)

internal fun applyVoiceRubberBandOffset(rawDragPx: Float, maxExtentPx: Float = 240f): Float {
    if (rawDragPx == 0f) return 0f
    val sign = if (rawDragPx >= 0f) 1f else -1f
    val mag = abs(rawDragPx)
    val damped = maxExtentPx * (1f - kotlin.math.exp((-mag / maxExtentPx).toDouble()).toFloat())
    return sign * damped
}

enum class VoiceCallPhase {
    CONNECTING,
    LIVE,
    RECONNECTING,
    ENDING,
    FAILED
}

internal enum class VoiceWsDisposeAction {
    SEND_CLOSE_AND_CLOSE,
    CLOSE_WITHOUT_SESSION_CLOSE,
    NO_OP
}

internal fun resolveVoiceWsDisposeAction(
    hasActiveSocket: Boolean,
    userEndedCall: Boolean,
    isReconnectDispose: Boolean
): VoiceWsDisposeAction {
    if (!hasActiveSocket) return VoiceWsDisposeAction.NO_OP
    if (userEndedCall || isReconnectDispose) return VoiceWsDisposeAction.CLOSE_WITHOUT_SESSION_CLOSE
    return VoiceWsDisposeAction.SEND_CLOSE_AND_CLOSE
}

enum class VoiceCallActivity {
    QUIET,
    CALLER_SPEAKING,
    AGENT_THINKING,
    AGENT_SPEAKING
}

enum class VoiceAudioRoute {
    SPEAKER,
    EARPIECE,
    BLUETOOTH
}

data class BargeInTruncation(
    val itemId: String?,
    val playedMs: Long
)

/** Queued audio chunk + generation gate for ordered sentence-by-sentence playback with instant barge-in drop. */
internal data class QueuedVoiceAudioChunk(
    val responseId: String,
    val bytes: ByteArray,
    val ext: String,
    val generation: Long
)

internal class VoiceAudioQueueGate {
    private val gen = AtomicLong(0L)
    fun currentGeneration(): Long = gen.get()
    fun advanceGeneration(): Long = gen.incrementAndGet()
    fun shouldPlay(chunkGeneration: Long): Boolean = chunkGeneration == gen.get()
}

/** Tracks cancelled/superseded response/item IDs after barge-in or turn switch so stale deltas/audio are ignored. */
internal class VoiceCancelledResponseTracker(private val maxIds: Int = 32) {
    private val cancelledResponseIds = LinkedHashSet<String>()
    private val cancelledItemIds = LinkedHashSet<String>()
    private var activeResponseId: String? = null
    private var awaitingNewResponse: Boolean = false

    @Synchronized
    fun markCancelled(responseId: String?, itemId: String?) {
        val cleanResp = responseId?.trim().orEmpty()
        if (cleanResp.isNotEmpty()) {
            cancelledResponseIds.remove(cleanResp)
            cancelledResponseIds.add(cleanResp)
            while (cancelledResponseIds.size > maxIds) {
                val it = cancelledResponseIds.iterator()
                if (it.hasNext()) {
                    it.next()
                    it.remove()
                }
            }
            if (activeResponseId == cleanResp) {
                activeResponseId = null
            }
        }
        val cleanItem = itemId?.trim().orEmpty()
        if (cleanItem.isNotEmpty()) {
            cancelledItemIds.remove(cleanItem)
            cancelledItemIds.add(cleanItem)
            while (cancelledItemIds.size > maxIds) {
                val it = cancelledItemIds.iterator()
                if (it.hasNext()) {
                    it.next()
                    it.remove()
                }
            }
        }
        awaitingNewResponse = true
    }

    @Synchronized
    fun onResponseCreated(responseId: String?) {
        val cleanNew = responseId?.trim()?.takeIf { it.isNotEmpty() }
        val prev = activeResponseId
        if (prev != null && prev != cleanNew) {
            cancelledResponseIds.remove(prev)
            cancelledResponseIds.add(prev)
            while (cancelledResponseIds.size > maxIds) {
                val it = cancelledResponseIds.iterator()
                if (it.hasNext()) {
                    it.next()
                    it.remove()
                }
            }
        }
        activeResponseId = cleanNew
        awaitingNewResponse = false
    }

    @Synchronized
    fun shouldIgnore(responseId: String?, itemId: String?): Boolean {
        val cleanResp = responseId?.trim().orEmpty()
        if (cleanResp.isNotEmpty() && cancelledResponseIds.contains(cleanResp)) return true
        val active = activeResponseId
        if (active != null && cleanResp.isNotEmpty() && cleanResp != active) return true
        val cleanItem = itemId?.trim().orEmpty()
        if (cleanItem.isNotEmpty() && cancelledItemIds.contains(cleanItem)) return true
        if (awaitingNewResponse && cleanResp.isEmpty() && cleanItem.isEmpty()) return true
        return false
    }

    @Synchronized
    fun reset() {
        cancelledResponseIds.clear()
        cancelledItemIds.clear()
        activeResponseId = null
        awaitingNewResponse = false
    }
}

internal fun formatVoiceErrorMessage(errCode: String?, rawMsg: String?, isZh: Boolean): String {
    val cleanCode = errCode?.trim().orEmpty()
    val cleanMsg = rawMsg?.trim().orEmpty()
    return when (cleanCode) {
        "stt_unavailable" -> if (isZh) {
            "语音识别 (STT) 服务异常或未配置，请在管理后台检查语音识别配置"
        } else {
            "Speech-to-text (STT) is unavailable or unconfigured. Check Admin voice settings."
        }
        "tts_unavailable" -> if (isZh) {
            "语音合成 (TTS) 服务异常或未配置，请在管理后台检查 TTS 配置"
        } else {
            "Text-to-speech (TTS) is unavailable or unconfigured. Check Admin voice settings."
        }
        "voice_llm_failed" -> if (isZh) {
            "语音模型调用失败：${cleanMsg.ifBlank { "请检查模型配置" }}"
        } else {
            "Voice model failed: ${cleanMsg.ifBlank { "check model configuration" }}"
        }
        "voice_empty_reply" -> if (isZh) {
            "语音模型返回空内容：${cleanMsg.ifBlank { "可尝试降低推理强度或切换更快的通话模型" }}"
        } else {
            "Voice model returned an empty reply: ${cleanMsg.ifBlank { "try lowering effort or choosing a faster voice model" }}"
        }
        "voice_turn_failed" -> if (isZh) {
            "语音回合处理失败${if (cleanMsg.isNotBlank()) "：$cleanMsg" else "，请重试"}"
        } else {
            "Voice turn failed${if (cleanMsg.isNotBlank()) ": $cleanMsg" else ", please retry"}"
        }
        "queue_full" -> if (isZh) {
            "语音请求排队已满，请稍后再试"
        } else {
            "Voice turn queue is full, please try again shortly"
        }
        "agent_not_found" -> if (isZh) "未找到对应的 Bot" else "Bot not found"
        "invalid_image" -> if (isZh) "屏幕画面格式无效" else "Invalid screen image format"
        "image_too_large" -> if (isZh) "屏幕画面体积过大，已跳过" else "Screen image exceeds size limit"
        "forbidden_agent", "forbidden_target" -> if (isZh) "无权访问该 Bot" else "Access denied for this Bot"
        "missing_target" -> if (isZh) "缺少转接目标 Bot" else "Target Bot is required"
        "binary_not_allowed", "invalid_json", "invalid_frame" -> if (isZh) {
            "语音信令格式异常，请重连重试"
        } else {
            "Invalid voice signaling frame, please reconnect"
        }
        else -> cleanMsg.ifBlank {
            if (isZh) "语音服务异常，请重试" else "Voice service error, please retry"
        }
    }
}

internal fun resolveVoiceEmptyTranscriptHint(isMuted: Boolean, isZh: Boolean): String =
    if (isMuted) {
        if (isZh) "已静音 · 点下方取消静音" else "Muted · Tap unmute below"
    } else {
        if (isZh) "开口说话即可开始对话" else "Start speaking to talk"
    }

internal fun shouldShowVoiceDonePill(
    phase: VoiceCallPhase,
    showKeyboardInput: Boolean,
    isMuted: Boolean,
    selectedVadPacing: VoiceVadPacing,
    hasUncommittedSpeech: Boolean
): Boolean =
    phase == VoiceCallPhase.LIVE &&
        !showKeyboardInput &&
        !isMuted &&
        (selectedVadPacing == VoiceVadPacing.MANUAL || hasUncommittedSpeech)

/** Computes exact millisecond playback offset from 24kHz mono PCM16 byte count. */
fun computePlayedAudioMs(
    playedAudioBytes: Long,
    sampleRateHz: Int = VOICE_SAMPLE_RATE_HZ
): Long {
    if (playedAudioBytes <= 0L || sampleRateHz <= 0) return 0L
    return (playedAudioBytes * 1000L) / (sampleRateHz.toLong() * 2L)
}

/**
 * Captures the active item ID and played millisecond offset BEFORE clearing/flushing playback state
 * so `response.cancel` + `conversation.item.truncate` never race with `stopActivePlayback()`.
 */
fun computeBargeInTruncation(
    activeItemId: String?,
    playedAudioBytes: Long,
    sampleRateHz: Int = VOICE_SAMPLE_RATE_HZ
): BargeInTruncation = BargeInTruncation(
    itemId = activeItemId?.takeIf { it.isNotBlank() },
    playedMs = computePlayedAudioMs(playedAudioBytes, sampleRateHz).coerceAtLeast(0L)
)

internal const val VOICE_REALTIME_PATH = "/local/voice/realtime"
internal const val VOICE_AUDIO_CHUNK_MAX_ITEMS = 64
internal const val VOICE_AUDIO_CHUNK_MAX_BYTES = 8L * 1024L * 1024L
internal const val VOICE_PCM_CHUNK_MAX_ITEMS = 256
internal const val VOICE_PCM_CHUNK_MAX_BYTES = 4L * 1024L * 1024L

internal class InvalidVoiceSessionException(message: String) : IllegalStateException(message)

private fun normalizeVoiceHost(rawHost: String?): String? {
    return rawHost?.trim()?.lowercase(Locale.US)
        ?.removePrefix("[")
        ?.removeSuffix("]")
        ?.takeIf { it.isNotEmpty() }
}

private fun formatVoiceHostForUrl(host: String): String {
    return if (host.contains(':') && !host.startsWith("[")) "[$host]" else host
}

private fun effectiveVoicePort(port: Int, scheme: String): Int {
    if (port > 0) return port
    return when (scheme) {
        "https", "wss" -> 443
        "http", "ws" -> 80
        else -> -1
    }
}

internal fun isValidVoiceClientSecret(secret: String?): Boolean {
    val clean = secret?.trim() ?: return false
    if (clean.isEmpty() || clean.length > 512) return false
    return clean.all { ch ->
        ch in 'A'..'Z' || ch in 'a'..'z' || ch in '0'..'9' || ch == '-' || ch == '_' || ch == '.'
    }
}

/**
 * Validates `rawWebsocketUrl` against `resolvedGatewayUrl` (plus optional paired Tailcat origins)
 * and rewrites it to the canonical active gateway WebSocket endpoint (`/local/voice/realtime`).
 * Rejects cross-origin hosts, userInfo/query/fragment injection, non-realtime paths, and `ws://`
 * downgrades when paired over `https://`.
 */
internal fun resolveValidatedVoiceWebsocketUrl(
    rawWebsocketUrl: String?,
    resolvedGatewayUrl: String?,
    extraAllowedOrigins: Collection<String> = emptyList()
): String? {
    val raw = rawWebsocketUrl?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    val gatewayStr = resolvedGatewayUrl?.trim()?.trimEnd('/')?.takeIf { it.isNotEmpty() } ?: return null
    val gatewayUri = runCatching { URI.create(gatewayStr) }.getOrNull() ?: return null
    if (gatewayUri.rawUserInfo != null) return null
    val gatewayScheme = gatewayUri.scheme?.lowercase(Locale.US) ?: return null
    if (gatewayScheme != "http" && gatewayScheme != "https") return null
    val gatewayHost = normalizeVoiceHost(gatewayUri.host) ?: return null
    val gatewayPort = effectiveVoicePort(gatewayUri.port, gatewayScheme)
    val expectedWsScheme = if (gatewayScheme == "https") "wss" else "ws"
    val defaultExpectedPort = if (expectedWsScheme == "wss") 443 else 80
    val portPart = if (gatewayPort != defaultExpectedPort) ":$gatewayPort" else ""
    val canonicalUrl = "$expectedWsScheme://${formatVoiceHostForUrl(gatewayHost)}$portPart$VOICE_REALTIME_PATH"

    if (!raw.startsWith("//") && !raw.contains("://") && !raw.contains(':')) {
        if (raw.contains('?') || raw.contains('#') || raw.contains('\\') || raw.contains('@') || raw.contains("..")) {
            return null
        }
        val rel = if (raw.startsWith("/")) raw else "/$raw"
        return if (rel == VOICE_REALTIME_PATH) canonicalUrl else null
    }

    val wsUri = runCatching { URI.create(raw) }.getOrNull() ?: return null
    if (wsUri.rawUserInfo != null || wsUri.rawQuery != null || wsUri.rawFragment != null) return null
    if (wsUri.rawPath != VOICE_REALTIME_PATH) return null

    val rawScheme = wsUri.scheme?.lowercase(Locale.US) ?: return null
    val normalizedWsScheme = when (rawScheme) {
        "wss", "https" -> "wss"
        "ws", "http" -> "ws"
        else -> return null
    }
    if (gatewayScheme == "https" && normalizedWsScheme != "wss") return null

    val wsHost = normalizeVoiceHost(wsUri.host) ?: return null
    val wsPort = effectiveVoicePort(wsUri.port, normalizedWsScheme)

    fun matchesHttpOrigin(originUri: URI): Boolean {
        if (originUri.rawUserInfo != null) return false
        val oScheme = originUri.scheme?.lowercase(Locale.US) ?: return false
        if (oScheme != "http" && oScheme != "https") return false
        val expectedOriginWs = if (oScheme == "https") "wss" else "ws"
        if (normalizedWsScheme != expectedOriginWs) return false
        val oHost = normalizeVoiceHost(originUri.host) ?: return false
        val oPort = effectiveVoicePort(originUri.port, oScheme)
        return wsHost == oHost && wsPort == oPort
    }

    val matchesGateway = matchesHttpOrigin(gatewayUri)
    val matchesExtra = extraAllowedOrigins.any { rawOrigin ->
        val clean = rawOrigin.trim().trimEnd('/')
        clean.isNotEmpty() && runCatching { URI.create(clean) }.getOrNull()?.let(::matchesHttpOrigin) == true
    }
    if (!matchesGateway && !matchesExtra) return null

    return canonicalUrl
}

/**
 * Thread-safe bounded audio queue enforcing both item count and total buffered byte caps
 * with non-blocking drop-oldest overflow handling.
 */
internal class BoundedVoiceAudioQueue<T>(
    private val maxItems: Int,
    private val maxBytes: Long,
    private val byteSizeOf: (T) -> Int
) {
    private val lock = Any()
    private val deque = ArrayDeque<T>()
    private var totalBytes: Long = 0L
    private val signal = Channel<Unit>(Channel.CONFLATED)

    val isEmpty: Boolean
        get() = synchronized(lock) { deque.isEmpty() }

    val size: Int
        get() = synchronized(lock) { deque.size }

    val bufferedBytes: Long
        get() = synchronized(lock) { totalBytes }

    fun trySend(item: T): Boolean {
        val itemBytes = byteSizeOf(item).coerceAtLeast(0).toLong()
        if (maxItems <= 0 || maxBytes <= 0L || itemBytes > maxBytes) {
            return false
        }
        synchronized(lock) {
            while (deque.size >= maxItems || totalBytes + itemBytes > maxBytes) {
                val dropped = deque.removeFirstOrNull() ?: break
                totalBytes = (totalBytes - byteSizeOf(dropped).coerceAtLeast(0)).coerceAtLeast(0L)
            }
            deque.addLast(item)
            totalBytes += itemBytes
        }
        signal.trySend(Unit)
        return true
    }

    fun tryReceive(): T? = synchronized(lock) {
        val head = deque.removeFirstOrNull() ?: return null
        totalBytes = (totalBytes - byteSizeOf(head).coerceAtLeast(0)).coerceAtLeast(0L)
        head
    }

    fun drain() {
        synchronized(lock) {
            deque.clear()
            totalBytes = 0L
        }
    }

    suspend fun receive(): T {
        while (true) {
            tryReceive()?.let { return it }
            signal.receive()
        }
    }
}

/** Computes normalized true RMS `[0f, 1f]` directly from PCM16 little-endian audio frames. */
fun computePcm16Rms(pcmBytes: ByteArray, length: Int = pcmBytes.size): Float {
    val usable = minOf(length, pcmBytes.size)
    if (usable < 2) return 0f
    var sumSq = 0.0
    var samples = 0
    var i = 0
    while (i + 1 < usable) {
        val sample = ((pcmBytes[i + 1].toInt() shl 8) or (pcmBytes[i].toInt() and 0xFF)).toShort().toDouble()
        val norm = sample / 32768.0
        sumSq += norm * norm
        samples++
        i += 2
    }
    if (samples == 0) return 0f
    return sqrt(sumSq / samples).toFloat().coerceIn(0f, 1f)
}

data class VadStepResult(
    val speechStarted: Boolean = false,
    val speechStoppedCommit: Boolean = false,
    val isSpeechActive: Boolean = false,
    val silenceElapsedMs: Long = 0L
)

/**
 * Client-side Silence VAD tracker for PCM16@24kHz capture:
 * - Detects speech onset once mic RMS >= [speechThreshold] for >= [speechOnsetMs].
 * - Auto-commits (`input_audio_buffer.commit`) after [silenceCommitMs] (900ms) of post-speech silence.
 * - Supports explicit manual "Done / Send" commits while resetting cleanly.
 */
class ClientSilenceVad(
    val speechThreshold: Float = 0.025f,
    val speechOnsetMs: Long = 120L,
    silenceCommitMs: Long = VOICE_VAD_SILENCE_MS,
    val bargeInThreshold: Float = 0.22f,
    val bargeInOnsetMs: Long = 450L,
    val silenceThreshold: Float = 0.014f
) {
    private val effectiveSilenceThreshold: Float = minOf(silenceThreshold, speechThreshold * 0.7f)
    var silenceCommitMs: Long = silenceCommitMs
    var autoCommitEnabled: Boolean = true
    var isSpeechActive: Boolean = false
        private set
    var hasUncommittedSpeech: Boolean = false
        private set
    private var consecutiveSpeechMs: Long = 0L
    private var consecutiveBargeInMs: Long = 0L
    var silenceAfterSpeechMs: Long = 0L
        private set

    fun updatePacing(pacing: VoiceVadPacing) {
        autoCommitEnabled = pacing.silenceMs != null
        pacing.silenceMs?.let { silenceCommitMs = it }
        silenceAfterSpeechMs = 0L
    }

    fun onAudioFrame(
        rms: Float,
        frameDurationMs: Long,
        isMuted: Boolean,
        isBotSpeaking: Boolean = false
    ): VadStepResult {
        val safeFrameMs = frameDurationMs.coerceAtLeast(1L)
        if (isMuted) {
            consecutiveSpeechMs = 0L
            consecutiveBargeInMs = 0L
            if (isSpeechActive || hasUncommittedSpeech) {
                silenceAfterSpeechMs += safeFrameMs
                if (autoCommitEnabled && silenceAfterSpeechMs >= silenceCommitMs) {
                    isSpeechActive = false
                    hasUncommittedSpeech = false
                    silenceAfterSpeechMs = 0L
                    return VadStepResult(speechStoppedCommit = true, isSpeechActive = false, silenceElapsedMs = 0L)
                }
                return VadStepResult(isSpeechActive = isSpeechActive, silenceElapsedMs = silenceAfterSpeechMs)
            }
            return VadStepResult()
        }

        if (isBotSpeaking) {
            consecutiveSpeechMs = 0L
            silenceAfterSpeechMs = 0L
            if (rms >= bargeInThreshold) {
                consecutiveBargeInMs += safeFrameMs
                if (consecutiveBargeInMs >= bargeInOnsetMs) {
                    consecutiveBargeInMs = 0L
                    isSpeechActive = true
                    hasUncommittedSpeech = true
                    return VadStepResult(speechStarted = true, isSpeechActive = true, silenceElapsedMs = 0L)
                }
            } else {
                consecutiveBargeInMs = 0L
            }
            return VadStepResult(isSpeechActive = isSpeechActive, silenceElapsedMs = 0L)
        }
        consecutiveBargeInMs = 0L

        if (rms >= speechThreshold) {
            silenceAfterSpeechMs = 0L
            consecutiveSpeechMs += safeFrameMs
            val startedNow = if (!isSpeechActive && consecutiveSpeechMs >= speechOnsetMs) {
                isSpeechActive = true
                hasUncommittedSpeech = true
                true
            } else {
                if (isSpeechActive) hasUncommittedSpeech = true
                false
            }
            return VadStepResult(
                speechStarted = startedNow,
                isSpeechActive = isSpeechActive,
                silenceElapsedMs = 0L
            )
        }

        val inTurn = isSpeechActive || hasUncommittedSpeech
        if (inTurn && rms >= effectiveSilenceThreshold) {
            // Hysteresis band: gentle tail syllables / breaths keep the current turn alive.
            silenceAfterSpeechMs = 0L
            return VadStepResult(isSpeechActive = isSpeechActive, silenceElapsedMs = 0L)
        }

        consecutiveSpeechMs = 0L
        if (inTurn) {
            if (!autoCommitEnabled) {
                // Manual pacing never auto-commits; keep uncommitted speech pending explicit commit.
                return VadStepResult(isSpeechActive = isSpeechActive, silenceElapsedMs = silenceAfterSpeechMs)
            }
            silenceAfterSpeechMs += safeFrameMs
            if (silenceAfterSpeechMs >= silenceCommitMs) {
                isSpeechActive = false
                hasUncommittedSpeech = false
                silenceAfterSpeechMs = 0L
                return VadStepResult(
                    speechStoppedCommit = true,
                    isSpeechActive = false,
                    silenceElapsedMs = 0L
                )
            }
            return VadStepResult(
                isSpeechActive = isSpeechActive,
                silenceElapsedMs = silenceAfterSpeechMs
            )
        }
        return VadStepResult()
    }

    fun onManualCommit(): Boolean {
        isSpeechActive = false
        hasUncommittedSpeech = false
        consecutiveSpeechMs = 0L
        silenceAfterSpeechMs = 0L
        return true
    }

    fun reset() {
        isSpeechActive = false
        hasUncommittedSpeech = false
        consecutiveSpeechMs = 0L
        consecutiveBargeInMs = 0L
        silenceAfterSpeechMs = 0L
    }
}

data class VoiceAudioFocusState(
    val isMuted: Boolean = false,
    val wasMutedBeforeLoss: Boolean = false,
    val pausedByFocusLoss: Boolean = false,
    val isDucking: Boolean = false
)

/** Pure audio-focus state reducer for transient loss / duck / gain transitions. */
fun reduceAudioFocusChange(current: VoiceAudioFocusState, focusChange: Int): VoiceAudioFocusState {
    return when (focusChange) {
        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT, AudioManager.AUDIOFOCUS_LOSS -> {
            val savedMuted = if (current.pausedByFocusLoss) current.wasMutedBeforeLoss else current.isMuted
            current.copy(
                isMuted = true,
                wasMutedBeforeLoss = savedMuted,
                pausedByFocusLoss = true,
                isDucking = false
            )
        }
        AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
            current.copy(isDucking = true)
        }
        AudioManager.AUDIOFOCUS_GAIN -> {
            if (current.pausedByFocusLoss) {
                current.copy(
                    isMuted = current.wasMutedBeforeLoss,
                    pausedByFocusLoss = false,
                    isDucking = false
                )
            } else {
                current.copy(isDucking = false)
            }
        }
        else -> current
    }
}

/** Returns true when `AudioRecord` has returned 0/error bytes continuously for >= [thresholdMs] (default 3s). */
fun shouldTriggerMicWatchdog(
    lastNonZeroReadAtMs: Long,
    nowMs: Long,
    thresholdMs: Long = VOICE_MIC_WATCHDOG_MS
): Boolean = (nowMs - lastNonZeroReadAtMs) >= thresholdMs

/** Synthesizes a gentle two-note sine envelope chime in PCM16@24kHz for connect/disconnect cues. */
fun synthesizeChimePcm16(isConnect: Boolean, sampleRate: Int = VOICE_SAMPLE_RATE_HZ): ByteArray {
    val freqs = if (isConnect) doubleArrayOf(523.25, 659.25) else doubleArrayOf(587.33, 392.00)
    val toneMs = 90
    val gapMs = 20
    val toneSamples = (sampleRate * toneMs) / 1000
    val gapSamples = (sampleRate * gapMs) / 1000
    val totalSamples = toneSamples * 2 + gapSamples
    val out = ByteArray(totalSamples * 2)
    val amp = 0.12 * 32767.0

    fun writeTone(startSample: Int, freq: Double) {
        for (i in 0 until toneSamples) {
            val env = 0.5 * (1.0 - cos((2.0 * PI * i) / (toneSamples - 1).coerceAtLeast(1)))
            val valD = sin(2.0 * PI * freq * i / sampleRate) * amp * env
            val s = valD.roundToInt().coerceIn(-32768, 32767).toShort()
            val byteIdx = (startSample + i) * 2
            out[byteIdx] = (s.toInt() and 0xFF).toByte()
            out[byteIdx + 1] = ((s.toInt() ushr 8) and 0xFF).toByte()
        }
    }
    writeTone(0, freqs[0])
    writeTone(toneSamples + gapSamples, freqs[1])
    return out
}

/** Maps live voice call phase/activity to living Bot avatar poses. */
fun resolveVoiceCallLivingState(phase: VoiceCallPhase, activity: VoiceCallActivity): BotLivingState {
    return when {
        phase == VoiceCallPhase.FAILED -> BotLivingState.FAILED
        phase == VoiceCallPhase.CONNECTING || phase == VoiceCallPhase.RECONNECTING -> BotLivingState.SPAWNING
        activity == VoiceCallActivity.AGENT_THINKING -> BotLivingState.THINKING
        activity == VoiceCallActivity.AGENT_SPEAKING -> BotLivingState.STREAMING
        activity == VoiceCallActivity.CALLER_SPEAKING -> BotLivingState.LISTENING
        phase == VoiceCallPhase.LIVE -> BotLivingState.LISTENING
        else -> BotLivingState.IDLE
    }
}

private data class LiveVoiceTurn(
    val id: String,
    val role: String,
    val text: String,
    val timestampMs: Long
)

private data class VoiceLanguageItem(
    val code: String,
    val zhLabel: String,
    val enLabel: String
)

private val VOICE_LANGUAGES = listOf(
    VoiceLanguageItem("auto", "自动", "Auto"),
    VoiceLanguageItem("zh-CN", "中文", "Chinese"),
    VoiceLanguageItem("en-US", "English", "English"),
    VoiceLanguageItem("ja-JP", "日本語", "Japanese"),
    VoiceLanguageItem("ko-KR", "한국어", "Korean"),
    VoiceLanguageItem("es-ES", "Español", "Spanish"),
    VoiceLanguageItem("fr-FR", "Français", "French"),
    VoiceLanguageItem("de-DE", "Deutsch", "German")
)

private val VOICE_SPEED_PRESETS = listOf(0.5f, 0.75f, 1.0f, 1.25f, 1.5f, 2.0f)

private val CURATED_TTS_VOICES = listOf(
    VoiceOption(id = "zh-CN-XiaoxiaoNeural", name = "晓晓 · 女声", language = "zh-CN"),
    VoiceOption(id = "zh-CN-YunxiNeural", name = "云希 · 男声", language = "zh-CN"),
    VoiceOption(id = "zh-CN-YunjianNeural", name = "云健 · 沉稳", language = "zh-CN"),
    VoiceOption(id = "zh-CN-XiaoyiNeural", name = "晓伊 · 清新", language = "zh-CN"),
    VoiceOption(id = "alloy", name = "Alloy", language = "en"),
    VoiceOption(id = "nova", name = "Nova", language = "en"),
    VoiceOption(id = "shimmer", name = "Shimmer", language = "en"),
    VoiceOption(id = "echo", name = "Echo", language = "en"),
    VoiceOption(id = "fable", name = "Fable", language = "en"),
    VoiceOption(id = "onyx", name = "Onyx", language = "en")
)

/**
 * App/Activity-scoped Voice Call session controller hoisted above [ChatScreen] so minimizing
 * or navigating to Home/Settings keeps the live call alive with [HiddenCallButton].
 */
@Stable
class VoiceCallSessionController {
    var activeAgent by mutableStateOf<AgentSummary?>(null)
        private set
    var activeCallId by mutableStateOf<String?>(null)
        private set
    var pendingIncomingCallId by mutableStateOf<String?>(null)
        private set
    var allAgents by mutableStateOf<List<AgentSummary>>(emptyList())
        private set
    var gatewayUrl by mutableStateOf<String?>(null)
        private set
    var sessionKey by mutableIntStateOf(0)
        private set
    var isSheetVisible by mutableStateOf(false)
        private set
    var phase by mutableStateOf(VoiceCallPhase.CONNECTING)
        internal set
    var activity by mutableStateOf(VoiceCallActivity.QUIET)
        internal set
    var elapsedSec by mutableIntStateOf(0)
        internal set
    var isMuted by mutableStateOf(false)
        internal set

    private var turnSender: ((String) -> Boolean)? = null
    private var hangupTrigger: (() -> Unit)? = null
    private var muteToggleTrigger: (() -> Unit)? = null

    val hasActiveCall: Boolean
        get() = activeAgent != null

    fun shouldShowMinimizedButton(): Boolean =
        hasActiveCall && !isSheetVisible && phase != VoiceCallPhase.ENDING

    fun isCallActiveFor(agentId: String): Boolean =
        activeAgent?.id == agentId && phase != VoiceCallPhase.ENDING

    fun updateTransferredAgent(target: AgentSummary, newCallId: String? = null) {
        activeAgent = target
        if (!newCallId.isNullOrBlank()) {
            activeCallId = newCallId
        }
    }

    fun updateGatewayUrl(gateway: String?) {
        val clean = gateway?.trim()?.takeIf { it.isNotEmpty() } ?: return
        gatewayUrl = clean
    }

    fun startOrExpandCall(
        agent: AgentSummary,
        agents: List<AgentSummary>,
        gateway: String?,
        callId: String? = null,
        incomingCallId: String? = null
    ) {
        allAgents = agents
        val cleanGateway = gateway?.trim()?.takeIf { it.isNotEmpty() }
        if (cleanGateway != null || gatewayUrl.isNullOrBlank()) {
            gatewayUrl = cleanGateway
        }
        if (!incomingCallId.isNullOrBlank()) {
            pendingIncomingCallId = incomingCallId
        }
        val current = activeAgent
        if (current != null && current.id == agent.id && phase != VoiceCallPhase.ENDING) {
            if (activeCallId.isNullOrBlank()) {
                activeCallId = callId?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
            }
            isSheetVisible = true
            return
        }
        activeAgent = agent
        activeCallId = callId?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
        phase = VoiceCallPhase.CONNECTING
        activity = VoiceCallActivity.QUIET
        elapsedSec = 0
        isMuted = false
        sessionKey += 1
        isSheetVisible = true
    }

    fun consumePendingIncomingCallId(): String? {
        val id = pendingIncomingCallId
        pendingIncomingCallId = null
        return id
    }

    fun minimizeSheet() {
        isSheetVisible = false
    }

    fun expandSheet() {
        if (activeAgent != null) {
            isSheetVisible = true
        }
    }

    fun registerTurnSender(sender: ((String) -> Boolean)?) {
        turnSender = sender
    }

    fun registerHangupTrigger(trigger: (() -> Unit)?) {
        hangupTrigger = trigger
    }

    fun registerMuteToggleTrigger(trigger: (() -> Unit)?) {
        muteToggleTrigger = trigger
    }

    fun toggleMute() {
        muteToggleTrigger?.invoke() ?: run { isMuted = !isMuted }
    }

    fun sendTextTurn(text: String): Boolean = turnSender?.invoke(text) == true

    fun hangup() {
        hangupTrigger?.invoke() ?: clearSession()
    }

    fun clearSession() {
        activeAgent = null
        activeCallId = null
        isSheetVisible = false
        turnSender = null
        hangupTrigger = null
        muteToggleTrigger = null
        phase = VoiceCallPhase.CONNECTING
        activity = VoiceCallActivity.QUIET
        elapsedSec = 0
        isMuted = false
    }
}

val LocalVoiceCallController = staticCompositionLocalOf<VoiceCallSessionController?> { null }

/**
 * Interactive 76.dp floating Voice Call Island (`SquircleShape`) with tap-to-mute button,
 * tap-body-to-expand, live status/timer, and 300f/30f rubber-band pull-down expansion gesture.
 */
@Composable
fun VoiceCallIsland(
    agent: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    elapsedSec: Int,
    phase: VoiceCallPhase,
    activity: VoiceCallActivity,
    isMuted: Boolean,
    onToggleMute: () -> Unit,
    onExpand: () -> Unit,
    onHangup: () -> Unit,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    val density = LocalDensity.current
    val scope = rememberCoroutineScope()
    val dragOffsetPx = remember { Animatable(0f) }
    val expandThresholdPx = with(density) { 46.dp.toPx() }
    val maxExtentPx = with(density) { 120.dp.toPx() }

    val pulseTransition = rememberInfiniteTransition(label = "voice_island_pulse")
    val dotScale by pulseTransition.animateFloat(
        initialValue = 0.85f,
        targetValue = 1.25f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 900, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Reverse
        ),
        label = "voice_island_dot"
    )
    val statusColor = when {
        phase == VoiceCallPhase.FAILED -> Color(0xFFEF4444)
        phase == VoiceCallPhase.RECONNECTING -> Color(0xFFF59E0B)
        isMuted -> Color(0xFFF87171)
        activity == VoiceCallActivity.AGENT_SPEAKING -> Color(0xFF86EFAC)
        activity == VoiceCallActivity.CALLER_SPEAKING -> Color(0xFF34D399)
        else -> Color(0xFF4ADE80)
    }
    val statusText = when {
        phase == VoiceCallPhase.CONNECTING -> tr("正在接通…", "Connecting…")
        phase == VoiceCallPhase.RECONNECTING -> tr("重连中…", "Reconnecting…")
        phase == VoiceCallPhase.FAILED -> tr("已断开", "Disconnected")
        isMuted -> tr("已静音 · 点击可取消", "Muted · Tap mic")
        activity == VoiceCallActivity.AGENT_SPEAKING -> tr("正在说话", "Speaking")
        activity == VoiceCallActivity.CALLER_SPEAKING -> tr("聆听中", "Listening")
        else -> tr("通话中 · 下拉展开", "On call · Pull to expand")
    }
    val islandBg = if (colors.isDark) Color(0xF0181C24) else Color(0xF212161E)

    Surface(
        onClick = {
            haptics.tick()
            onExpand()
        },
        shape = SquircleShape(RokBotRadius.card),
        color = islandBg,
        border = BorderStroke(1.dp, Color.White.copy(alpha = 0.18f)),
        shadowElevation = 8.dp,
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 14.dp)
            .height(VOICE_ISLAND_HEIGHT_DP)
            .offset { IntOffset(0, dragOffsetPx.value.roundToInt()) }
            .pointerInput(Unit) {
                var rawDrag = 0f
                detectVerticalDragGestures(
                    onDragStart = { rawDrag = 0f },
                    onDragEnd = {
                        val reached = rawDrag >= expandThresholdPx
                        scope.launch {
                            dragOffsetPx.animateTo(0f, VoiceRubberBandSpring)
                        }
                        if (reached) {
                            haptics.confirm()
                            onExpand()
                        }
                    },
                    onDragCancel = {
                        scope.launch { dragOffsetPx.animateTo(0f, VoiceRubberBandSpring) }
                    },
                    onVerticalDrag = { _, dragAmount ->
                        rawDrag += dragAmount
                        val rubber = applyVoiceRubberBandOffset(rawDrag, maxExtentPx)
                        scope.launch { dragOffsetPx.snapTo(rubber) }
                    }
                )
            }
    ) {
        Row(
            modifier = Modifier
                .fillMaxSize()
                .padding(horizontal = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Box(contentAlignment = Alignment.BottomEnd) {
                AgentAvatar(
                    agent = agent,
                    allAgents = allAgents,
                    gatewayUrl = gatewayUrl,
                    size = 44.dp,
                    livingState = resolveVoiceCallLivingState(phase, activity)
                )
                Box(
                    modifier = Modifier
                        .size(10.dp)
                        .scale(dotScale)
                        .clip(CircleShape)
                        .background(statusColor)
                )
            }

            Column(modifier = Modifier.weight(1f)) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    Text(
                        text = agent.name.ifBlank { agent.id },
                        color = Color.White,
                        fontSize = 14.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false)
                    )
                    Surface(
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = Color.White.copy(alpha = 0.12f)
                    ) {
                        Text(
                            text = "%02d:%02d".format(elapsedSec / 60, elapsedSec % 60),
                            color = Color.White,
                            fontSize = 11.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            style = TextStyle(fontFeatureSettings = "tnum"),
                            modifier = Modifier.padding(horizontal = 7.dp, vertical = 2.dp)
                        )
                    }
                }
                Spacer(Modifier.height(2.dp))
                Text(
                    text = if (isZh) statusText else statusText,
                    color = Color.White.copy(alpha = 0.74f),
                    fontSize = 12.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )
            }

            Surface(
                onClick = {
                    haptics.switchToggle()
                    onToggleMute()
                },
                shape = CircleShape,
                color = if (isMuted) Color(0x38EF4444) else Color.White.copy(alpha = 0.14f),
                modifier = Modifier.size(38.dp)
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = if (isMuted) Icons.Rounded.MicOff else Icons.Rounded.Mic,
                        contentDescription = if (isMuted) tr("取消静音", "Unmute") else tr("静音", "Mute"),
                        tint = if (isMuted) Color(0xFFF87171) else Color.White,
                        modifier = Modifier.size(18.dp)
                    )
                }
            }

            Surface(
                onClick = {
                    haptics.confirm()
                    onHangup()
                },
                shape = CircleShape,
                color = Color(0xFFEF4444),
                modifier = Modifier.size(38.dp)
            ) {
                Box(contentAlignment = Alignment.Center) {
                    Icon(
                        imageVector = Icons.Rounded.CallEnd,
                        contentDescription = tr("挂断", "Hang up"),
                        tint = Color.White,
                        modifier = Modifier.size(18.dp)
                    )
                }
            }
        }
    }
}

@Composable
fun MinimizedCallTopBarButton(
    elapsedSec: Int,
    phase: VoiceCallPhase,
    isMuted: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    agent: AgentSummary? = null
) {
    val haptics = rememberRokBotHaptics()
    val interaction = remember { MutableInteractionSource() }
    val bgColor = when (phase) {
        VoiceCallPhase.FAILED -> Color(0xFFDC2626)
        VoiceCallPhase.RECONNECTING -> Color(0xFFD97706)
        else -> Color(0xFF16A34A)
    }
    val borderColor = when (phase) {
        VoiceCallPhase.FAILED -> Color(0xFFF87171)
        VoiceCallPhase.RECONNECTING -> Color(0xFFFBBF24)
        else -> Color(0xFF4ADE80)
    }
    val labelText = if (phase == VoiceCallPhase.CONNECTING && elapsedSec <= 0) {
        "…"
    } else {
        "%02d:%02d".format(elapsedSec / 60, elapsedSec % 60)
    }
    Surface(
        onClick = {
            haptics.tick()
            onClick()
        },
        interactionSource = interaction,
        shape = CircleShape,
        color = bgColor,
        border = BorderStroke(1.dp, borderColor),
        shadowElevation = 0.dp,
        tonalElevation = 0.dp,
        modifier = modifier
            .height(RokBotSize.circleButton)
            .rokBotPressScale(pressedScale = 0.95f, interactionSource = interaction)
            .rokBotSoftShadow(shapeRadiusDp = 20.dp)
    ) {
        Row(
            modifier = Modifier.padding(
                start = if (agent != null) 7.dp else 11.dp,
                end = 11.dp
            ),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp)
        ) {
            if (agent != null) {
                AgentAvatar(
                    agent = agent,
                    allAgents = emptyList(),
                    gatewayUrl = null,
                    size = 20.dp
                )
            }
            Icon(
                imageVector = if (isMuted) Icons.Rounded.MicOff else Icons.Rounded.Call,
                contentDescription = tr("回到通话", "Return to call"),
                tint = Color.White,
                modifier = Modifier.size(14.dp)
            )
            Text(
                text = labelText,
                color = Color.White,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                style = TextStyle(fontFeatureSettings = "tnum")
            )
        }
    }
}

@Composable
fun HiddenCallButton(
    elapsedSec: Int,
    agentName: String?,
    isMuted: Boolean,
    activity: VoiceCallActivity,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
    agent: AgentSummary? = null
) {
    MinimizedCallTopBarButton(
        elapsedSec = elapsedSec,
        phase = VoiceCallPhase.LIVE,
        isMuted = isMuted,
        onClick = onClick,
        modifier = modifier,
        agent = agent
    )
}

/** Shown while user speech is being transcribed and the Bot is thinking. */
@Composable
fun VoiceCallPendingBar(
    isZh: Boolean,
    accentColor: Color,
    modifier: Modifier = Modifier
) {
    val transition = rememberInfiniteTransition(label = "voice_pending_bar")
    val pulse by transition.animateFloat(
        initialValue = 0.35f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 750, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Reverse
        ),
        label = "voice_pending_alpha"
    )
    Surface(
        shape = RoundedCornerShape(RokBotRadius.pill),
        color = accentColor.copy(alpha = 0.16f),
        border = BorderStroke(RokBotSize.border, accentColor.copy(alpha = 0.36f)),
        modifier = modifier
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 14.dp, vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            CircularProgressIndicator(
                modifier = Modifier.size(13.dp),
                strokeWidth = 2.dp,
                color = accentColor
            )
            Text(
                text = if (isZh) "正在识别与思考…" else "Transcribing & thinking…",
                color = Color.White.copy(alpha = 0.72f + 0.28f * pulse),
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium
            )
        }
    }
}

/**
 * Root-level Voice Call host mounted in [MainActivity] above [RokBotNavHost] so calls survive
 * route changes and display [VoiceCallIsland] when minimized.
 */
@Composable
fun VoiceCallSessionHost(
    controller: VoiceCallSessionController,
    repository: ChatRepository,
    isOnChatOrDetailRoute: Boolean,
    showFloatingMinimizedPill: Boolean = false,
    modifier: Modifier = Modifier
) {
    val agent = controller.activeAgent ?: return
    Box(modifier = modifier.fillMaxSize()) {
        key(controller.sessionKey) {
            VoiceCallSessionContent(
                agent = agent,
                allAgents = controller.allAgents,
                gatewayUrl = controller.gatewayUrl,
                repository = repository,
                controller = controller,
                isSheetVisible = controller.isSheetVisible,
                showFloatingMinimizedPill = showFloatingMinimizedPill,
                onMinimize = { controller.minimizeSheet() },
                onExpand = { controller.expandSheet() },
                onDismiss = { controller.clearSession() }
            )
        }
    }
}

/** Backwards-compatible standalone entry point if invoked directly outside [VoiceCallSessionHost]. */
@Composable
fun VoiceCallOverlay(
    agent: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    repository: ChatRepository,
    onDismiss: () -> Unit,
    onRegisterVoiceTurnSender: (((String) -> Boolean)?) -> Unit = {},
    modifier: Modifier = Modifier
) {
    val standaloneController = remember(agent.id) {
        VoiceCallSessionController().apply {
            startOrExpandCall(agent, allAgents, gatewayUrl)
        }
    }
    DisposableEffect(standaloneController) {
        onDispose { standaloneController.clearSession() }
    }
    VoiceCallSessionContent(
        agent = agent,
        allAgents = allAgents,
        gatewayUrl = gatewayUrl,
        repository = repository,
        controller = standaloneController,
        isSheetVisible = standaloneController.isSheetVisible,
        onMinimize = { standaloneController.minimizeSheet() },
        onExpand = { standaloneController.expandSheet() },
        onDismiss = onDismiss,
        onRegisterVoiceTurnSender = onRegisterVoiceTurnSender,
        modifier = modifier
    )
}

@OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)
@Composable
private fun VoiceCallSessionContent(
    agent: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    repository: ChatRepository,
    controller: VoiceCallSessionController,
    isSheetVisible: Boolean,
    showFloatingMinimizedPill: Boolean = false,
    onMinimize: () -> Unit,
    onExpand: () -> Unit,
    onDismiss: () -> Unit,
    onRegisterVoiceTurnSender: (((String) -> Boolean)?) -> Unit = {},
    modifier: Modifier = Modifier
) {
    val context = LocalContext.current
    val colors = RokBotPalette
    val botTint = LocalBotTint.current
    val isZh = LocalIsChinese.current
    val scope = rememberCoroutineScope()
    val haptics = rememberRokBotHaptics()
    val backSwipeLock = LocalBackSwipeLock.current
    DisposableEffect(backSwipeLock, isSheetVisible) {
        if (backSwipeLock != null && isSheetVisible) backSwipeLock.overlayLockCount += 1
        onDispose {
            if (backSwipeLock != null && isSheetVisible) {
                backSwipeLock.overlayLockCount = (backSwipeLock.overlayLockCount - 1).coerceAtLeast(0)
            }
        }
    }
    val accentColor = if (botTint.enabled) botTint.strong else colors.blueAccent
    val onAccentColor = if (botTint.enabled) botTint.onSolid else colors.accentText

    var hasPermission by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        )
    }
    var micUnavailable by remember { mutableStateOf(false) }
    var micPermissionDenied by remember { mutableStateOf(false) }
    val permLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        hasPermission = granted
        if (!granted) {
            micUnavailable = true
            micPermissionDenied = true
        } else {
            micPermissionDenied = false
        }
    }
    LaunchedEffect(Unit) {
        if (!hasPermission) permLauncher.launch(Manifest.permission.RECORD_AUDIO)
    }

    val langPrefs = remember { context.getSharedPreferences("rokbot_voice_lang", Context.MODE_PRIVATE) }
    val savedPref = remember(agent.id) { repository.getBotVoicePreference(agent.id) }
    var selectedLanguage by remember(agent.id) {
        mutableStateOf(langPrefs.getString("lang_${agent.id}", "auto") ?: "auto")
    }
    var selectedVadPacing by remember(agent.id) {
        mutableStateOf(VoiceVadPacing.fromId(langPrefs.getString("vad_pacing_${agent.id}", null)))
    }
    var selectedVoiceId by remember(agent.id) { mutableStateOf(savedPref?.resolvedId) }
    var selectedSpeed by remember(agent.id) {
        mutableFloatStateOf((savedPref?.speed ?: 1.0f).coerceIn(0.5f, 2.0f))
    }

    val callId = remember(controller.sessionKey) {
        controller.activeCallId?.takeIf { it.isNotBlank() } ?: UUID.randomUUID().toString()
    }
    val callStartedAtMs = remember(controller.sessionKey) { System.currentTimeMillis() }
    var currentAgent by remember(controller.sessionKey) { mutableStateOf(agent) }
    var showTransferSheet by remember { mutableStateOf(false) }
    var transferringCall by remember { mutableStateOf(false) }

    var phase by remember { mutableStateOf(VoiceCallPhase.CONNECTING) }
    var activity by remember { mutableStateOf(VoiceCallActivity.QUIET) }
    var reconnectAttempt by remember { mutableIntStateOf(0) }
    var wsConnectionGeneration by remember { mutableIntStateOf(0) }
    var userEndedCall by remember { mutableStateOf(false) }
    var connectFeedbackPlayed by remember { mutableStateOf(false) }
    var receiptRecorded by remember { mutableStateOf(false) }

    var transcriptLine by remember { mutableStateOf("") }
    var userSubtitleLine by remember { mutableStateOf("") }
    val liveTurns = remember { mutableStateListOf<LiveVoiceTurn>() }
    var liveInputText by remember { mutableStateOf("") }
    var errorLine by remember { mutableStateOf<String?>(null) }

    var isMuted by remember { mutableStateOf(false) }
    var audioFocusState by remember { mutableStateOf(VoiceAudioFocusState()) }
    var audioRoute by remember { mutableStateOf(VoiceAudioRoute.SPEAKER) }
    var bluetoothAvailable by remember { mutableStateOf(false) }
    var wiredAvailable by remember { mutableStateOf(false) }
    var elapsedSec by remember { mutableIntStateOf(0) }
    var micRmsLevel by remember { mutableFloatStateOf(0f) }
    var speakerRmsLevel by remember { mutableFloatStateOf(0f) }
    val rmsWaveformHistory = remember { mutableStateListOf<Float>() }
    var hasUncommittedSpeech by remember { mutableStateOf(false) }

    var showFeedbackSheet by remember { mutableStateOf(false) }
    var feedbackSubmitted by remember { mutableStateOf(false) }
    var feedbackRating by remember { mutableStateOf<String?>(null) }
    var feedbackComment by remember { mutableStateOf("") }

    var voiceOptions by remember { mutableStateOf<VoiceOptionsResponse?>(null) }
    var loadingVoiceOptions by remember { mutableStateOf(false) }
    var preferenceFeedback by remember { mutableStateOf<String?>(null) }

    val wsRef = remember { mutableStateOf<WebSocket?>(null) }
    val audioTrackRef = remember { mutableStateOf<AudioTrack?>(null) }
    val mediaPlayerRef = remember { mutableStateOf<MediaPlayer?>(null) }
    val mp3PlaybackJobRef = remember { mutableStateOf<kotlinx.coroutines.Job?>(null) }
    val remoteHangupEndingRef = remember { mutableStateOf<String?>(null) }
    val remoteHangupJobRef = remember { mutableStateOf<kotlinx.coroutines.Job?>(null) }
    val audioQueueGate = remember { VoiceAudioQueueGate() }
    val cancelledResponseTracker = remember { VoiceCancelledResponseTracker() }
    val audioChunkQueue = remember {
        BoundedVoiceAudioQueue<QueuedVoiceAudioChunk>(
            maxItems = VOICE_AUDIO_CHUNK_MAX_ITEMS,
            maxBytes = VOICE_AUDIO_CHUNK_MAX_BYTES,
            byteSizeOf = { it.bytes.size }
        )
    }
    val pcmChunkQueue = remember {
        BoundedVoiceAudioQueue<Pair<Long, ByteArray>>(
            maxItems = VOICE_PCM_CHUNK_MAX_ITEMS,
            maxBytes = VOICE_PCM_CHUNK_MAX_BYTES,
            byteSizeOf = { it.second.size }
        )
    }
    val responseDoneForCurrentIdRef = remember { mutableStateOf(false) }
    val currentResponseIdRef = remember { mutableStateOf<String?>(null) }
    val currentResponseItemIdRef = remember { mutableStateOf<String?>(null) }
    val playbackDoneItemIdRef = remember { mutableStateOf<String?>(null) }
    val pcmConsumingRef = remember { mutableStateOf(false) }
    val audioTrackDrainingRef = remember { mutableStateOf(false) }
    val fallbackTtsPendingRef = remember { mutableStateOf(false) }
    val receivedMp3RespIdRef = remember { mutableStateOf<String?>(null) }
    val receivedAudioRespIdRef = remember { mutableStateOf<String?>(null) }
    val playedAudioBytesRef = remember { mutableLongStateOf(0L) }
    val audioTrackWrittenFramesRef = remember { mutableLongStateOf(0L) }
    val vadRef = remember { ClientSilenceVad() }
    val latestOnDismiss by rememberUpdatedState(onDismiss)

    // Keep controller state mirrored for HiddenCallButton
    LaunchedEffect(phase, activity, elapsedSec, isMuted) {
        controller.phase = phase
        controller.activity = activity
        controller.elapsedSec = elapsedSec
        controller.isMuted = isMuted
    }

    fun pushWaveformSample(rms: Float) {
        val clamped = rms.coerceIn(0f, 1f)
        if (rmsWaveformHistory.size >= 24) {
            rmsWaveformHistory.removeAt(0)
        }
        rmsWaveformHistory.add(clamped)
    }

    val mergedVoices = remember(voiceOptions, selectedLanguage) {
        val byId = LinkedHashMap<String, VoiceOption>()
        voiceOptions?.voices.orEmpty().forEach { v ->
            if (v.id.isNotBlank()) byId[v.id] = v
        }
        CURATED_TTS_VOICES.forEach { v ->
            byId.putIfAbsent(v.id, v)
        }
        val all = byId.values.toList()
        when {
            selectedLanguage.startsWith("zh") -> all.sortedByDescending { it.language?.startsWith("zh") == true }
            selectedLanguage.startsWith("en") -> all.sortedByDescending { it.language?.startsWith("en") == true }
            else -> all
        }
    }

    fun applyAudioRoute(route: VoiceAudioRoute) {
        audioRoute = route
        val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
        applyAudioRoutingCompat(am, route)
    }

    fun stopActivePlayback() {
        audioQueueGate.advanceGeneration()
        audioChunkQueue.drain()
        pcmChunkQueue.drain()
        mp3PlaybackJobRef.value?.cancel()
        mp3PlaybackJobRef.value = null
        runCatching { mediaPlayerRef.value?.stop() }
        runCatching { mediaPlayerRef.value?.release() }
        mediaPlayerRef.value = null
        runCatching {
            audioTrackRef.value?.pause()
            audioTrackRef.value?.flush()
            audioTrackRef.value?.play()
        }
        audioTrackWrittenFramesRef.longValue = 0L
        playedAudioBytesRef.longValue = 0L
        currentResponseItemIdRef.value = null
        speakerRmsLevel = 0f
        if (activity == VoiceCallActivity.AGENT_SPEAKING) {
            activity = VoiceCallActivity.QUIET
        }
    }

    fun commitPendingAssistantTranscriptIfNeeded() {
        val replyText = transcriptLine.trim()
        if (replyText.isNotBlank()) {
            val last = liveTurns.lastOrNull()
            if (last == null || last.role != "assistant" || last.text.trim() != replyText) {
                liveTurns.add(
                    LiveVoiceTurn(
                        id = "a-${System.currentTimeMillis()}-${liveTurns.size}",
                        role = "assistant",
                        text = replyText,
                        timestampMs = System.currentTimeMillis()
                    )
                )
            }
        }
        transcriptLine = ""
    }

    fun performBargeIn(webSocket: WebSocket?) {
        // Capture item ID and playedMs BEFORE stopActivePlayback() clears them!
        val truncation = computeBargeInTruncation(
            activeItemId = currentResponseItemIdRef.value,
            playedAudioBytes = playedAudioBytesRef.longValue,
            sampleRateHz = VOICE_SAMPLE_RATE_HZ
        )
        cancelledResponseTracker.markCancelled(
            responseId = currentResponseIdRef.value,
            itemId = currentResponseItemIdRef.value
        )
        commitPendingAssistantTranscriptIfNeeded()
        responseDoneForCurrentIdRef.value = false
        stopActivePlayback()
        if (webSocket != null) {
            runCatching {
                webSocket.send(buildJsonObject { put("type", "response.cancel") }.toString())
                if (!truncation.itemId.isNullOrBlank()) {
                    webSocket.send(
                        buildJsonObject {
                            put("type", "conversation.item.truncate")
                            put("item_id", truncation.itemId)
                            put("content_index", 0)
                            put("audio_end_ms", truncation.playedMs)
                        }.toString()
                    )
                }
            }
        }
    }

    fun playSynthesizedAudio(bytes: ByteArray, ext: String, responseId: String = currentResponseIdRef.value ?: "") {
        if (bytes.isEmpty() || phase == VoiceCallPhase.ENDING || userEndedCall) return
        audioChunkQueue.trySend(
            QueuedVoiceAudioChunk(
                responseId = responseId,
                bytes = bytes,
                ext = ext,
                generation = audioQueueGate.currentGeneration()
            )
        )
    }

    fun persistVoicePref(voiceId: String?, speed: Float, language: String = selectedLanguage) {
        val snappedSpeed = ((speed * 100f).roundToInt() / 100f).coerceIn(0.5f, 2.0f)
        repository.saveBotVoicePreference(agent.id, voiceId, snappedSpeed)
        langPrefs.edit().putString("lang_${agent.id}", language).apply()
        scope.launch {
            runCatching { repository.api.setVoicePreference(agent.id, voiceId, snappedSpeed) }
                .onSuccess { res ->
                    preferenceFeedback = if (res.applied) {
                        if (isZh) "已应用，将从下一句回复开始生效。" else "Applied. Takes effect on the next reply."
                    } else {
                        if (isZh) "已保存，下次通话生效。" else "Saved. Takes effect on the next call."
                    }
                }
            runCatching {
                wsRef.value?.send(
                    buildJsonObject {
                        put("type", "session.update")
                        putJsonObject("session") {
                            if (!voiceId.isNullOrBlank()) put("voice", voiceId)
                            put("speed", snappedSpeed)
                            if (language != "auto") put("language", language)
                            val pacing = selectedVadPacing
                            if (pacing.silenceMs != null) {
                                putJsonObject("turn_detection") {
                                    put("type", "server_vad")
                                    put("silence_duration_ms", pacing.silenceMs)
                                }
                            } else {
                                put("turn_detection", JsonNull)
                            }
                        }
                    }.toString()
                )
            }
        }
    }

    fun applyVadPacing(pacing: VoiceVadPacing) {
        selectedVadPacing = pacing
        langPrefs.edit().putString("vad_pacing_${agent.id}", pacing.id).apply()
        vadRef.updatePacing(pacing)
        preferenceFeedback = if (isZh) {
            "已应用断句节奏：${pacing.zhLabel}"
        } else {
            "Turn pacing: ${pacing.enLabel}"
        }
        runCatching {
            wsRef.value?.send(
                buildJsonObject {
                    put("type", "session.update")
                    putJsonObject("session") {
                        if (pacing.silenceMs != null) {
                            putJsonObject("turn_detection") {
                                put("type", "server_vad")
                                put("silence_duration_ms", pacing.silenceMs)
                            }
                        } else {
                            put("turn_detection", JsonNull)
                        }
                    }
                }.toString()
            )
        }
    }

    fun commitVoiceAudioBuffer(manual: Boolean): Boolean {
        val ws = wsRef.value ?: return false
        if (phase != VoiceCallPhase.LIVE) return false
        if (manual) {
            vadRef.onManualCommit()
        }
        hasUncommittedSpeech = false
        val sent = runCatching {
            ws.send(buildJsonObject { put("type", "input_audio_buffer.commit") }.toString())
        }.getOrDefault(false)
        if (sent) {
            activity = VoiceCallActivity.AGENT_THINKING
        }
        return sent
    }

    fun sendVoiceTextTurn(rawText: String): Boolean {
        val trimmed = rawText.trim()
        if (trimmed.isEmpty()) return false
        val ws = wsRef.value ?: return false
        if (phase != VoiceCallPhase.LIVE) return false
        val createFrame = buildJsonObject {
            put("type", "conversation.item.create")
            putJsonObject("item") {
                put("type", "message")
                put("role", "user")
                putJsonArray("content") {
                    addJsonObject {
                        put("type", "input_text")
                        put("text", trimmed)
                    }
                }
            }
        }.toString()
        val respFrame = buildJsonObject {
            put("type", "response.create")
        }.toString()
        val okCreate = runCatching { ws.send(createFrame) }.getOrDefault(false)
        val okResp = if (okCreate) runCatching { ws.send(respFrame) }.getOrDefault(false) else false
        if (okCreate) {
            userSubtitleLine = trimmed
            transcriptLine = ""
            liveTurns.add(
                LiveVoiceTurn(
                    id = "u-${System.currentTimeMillis()}-${liveTurns.size}",
                    role = "user",
                    text = trimmed,
                    timestampMs = System.currentTimeMillis()
                )
            )
            activity = VoiceCallActivity.AGENT_THINKING
        }
        return okCreate && okResp
    }

    fun recordCallReceiptOnce(ending: String) {
        if (receiptRecorded) return
        if (liveTurns.isEmpty() && elapsedSec <= 0) return
        receiptRecorded = true
        val endedAtMs = System.currentTimeMillis()
        val durationMs = maxOf(elapsedSec * 1000L, endedAtMs - callStartedAtMs).coerceAtLeast(0L)
        val modelTurns = liveTurns.map { t ->
            VoiceCallTurn(
                id = t.id,
                speaker = t.role,
                text = t.text,
                atMs = t.timestampMs,
                timestampMs = t.timestampMs
            )
        }
        repository.recordAndInsertOptimisticVoiceCallReceipt(
            agentId = agent.id,
            callId = callId,
            startedAtMs = callStartedAtMs,
            endedAtMs = endedAtMs,
            durationMs = durationMs,
            turns = modelTurns,
            ending = ending
        )
    }

    fun finalizeRemoteHangup(ending: String = "agent-ended", showToast: Boolean = true) {
        if (userEndedCall) return
        userEndedCall = true
        remoteHangupJobRef.value?.cancel()
        remoteHangupJobRef.value = null
        remoteHangupEndingRef.value = null
        phase = VoiceCallPhase.ENDING
        activity = VoiceCallActivity.QUIET
        commitPendingAssistantTranscriptIfNeeded()
        scope.launch(Dispatchers.IO) { playVoiceCallChime(isConnect = false) }
        stopActivePlayback()
        runCatching {
            wsRef.value?.close(
                1000,
                if (ending == "agent-ended") "Ended by assistant" else "Remote closed"
            )
        }
        wsRef.value = null
        VoiceCallService.stop(context)
        recordCallReceiptOnce(ending = ending)
        if (showToast && ending == "agent-ended") {
            val botName = currentAgent.name
            val msg = if (isZh) "$botName 已挂断通话" else "$botName ended the call"
            Toast.makeText(context, msg, Toast.LENGTH_SHORT).show()
        }
        controller.minimizeSheet()
        latestOnDismiss()
    }

    fun hasPendingAudioPlayback(): Boolean {
        return activity == VoiceCallActivity.AGENT_SPEAKING ||
            mediaPlayerRef.value != null ||
            mp3PlaybackJobRef.value?.isActive == true ||
            pcmConsumingRef.value ||
            audioTrackDrainingRef.value ||
            fallbackTtsPendingRef.value ||
            !audioChunkQueue.isEmpty ||
            !pcmChunkQueue.isEmpty
    }

    fun sendPlaybackDoneIfNeeded(webSocket: WebSocket?) {
        val itemId = currentResponseItemIdRef.value
        if (!itemId.isNullOrBlank()) {
            playbackDoneItemIdRef.value = itemId
        }
        if (!itemId.isNullOrBlank() && webSocket != null) {
            runCatching {
                webSocket.send(
                    buildJsonObject {
                        put("type", "response.playback.done")
                        put("item_id", itemId)
                    }.toString()
                )
            }
        }
        val pendingEnding = remoteHangupEndingRef.value
        if (pendingEnding != null) {
            remoteHangupJobRef.value?.cancel()
            remoteHangupJobRef.value = scope.launch(Dispatchers.Main) {
                delay(350L)
                finalizeRemoteHangup(
                    ending = pendingEnding,
                    showToast = pendingEnding == "agent-ended"
                )
            }
        }
    }

    fun triggerHangup() {
        if (userEndedCall) return
        remoteHangupJobRef.value?.cancel()
        remoteHangupJobRef.value = null
        remoteHangupEndingRef.value = null
        userEndedCall = true
        phase = VoiceCallPhase.ENDING
        activity = VoiceCallActivity.QUIET
        haptics.heavyClick()
        scope.launch(Dispatchers.IO) { playVoiceCallChime(isConnect = false) }
        stopActivePlayback()
        runCatching {
            wsRef.value?.send(buildJsonObject { put("type", "session.close") }.toString())
            wsRef.value?.close(1000, "User ended call")
        }
        wsRef.value = null
        VoiceCallService.stop(context)
        recordCallReceiptOnce(ending = "user-ended")
        controller.minimizeSheet()
        // Post-call feedback sheet intentionally disabled per user preference.
        latestOnDismiss()
    }

    // Load real voice options upfront
    LaunchedEffect(agent.id) {
        if (voiceOptions == null && !loadingVoiceOptions) {
            loadingVoiceOptions = true
            voiceOptions = runCatching { repository.api.getVoiceOptions() }.getOrNull()
            loadingVoiceOptions = false
        }
    }

    fun applyMutedState(muted: Boolean, pausedByFocusLoss: Boolean = false) {
        isMuted = muted
        audioFocusState = audioFocusState.copy(isMuted = muted, pausedByFocusLoss = pausedByFocusLoss)
        if (muted) {
            vadRef.reset()
            hasUncommittedSpeech = false
            if (activity == VoiceCallActivity.CALLER_SPEAKING) {
                activity = VoiceCallActivity.QUIET
            }
        }
    }

    // Expose live voice turn sender, mute toggle & hangup trigger to ChatScreen / Controller
    DisposableEffect(currentAgent.id, controller) {
        val sender: (String) -> Boolean = { text -> sendVoiceTextTurn(text) }
        controller.registerTurnSender(sender)
        controller.registerHangupTrigger { triggerHangup() }
        controller.registerMuteToggleTrigger {
            applyMutedState(!isMuted)
        }
        onRegisterVoiceTurnSender(sender)
        onDispose {
            controller.registerTurnSender(null)
            controller.registerHangupTrigger(null)
            controller.registerMuteToggleTrigger(null)
            onRegisterVoiceTurnSender(null)
        }
    }

    fun handleTransferredEvent(toAgentId: String, toAgentName: String, greeting: String?) {
        val target = allAgents.find { it.id == toAgentId }
            ?: currentAgent.copy(id = toAgentId, name = toAgentName.ifBlank { toAgentId })
        currentAgent = target
        controller.updateTransferredAgent(target)
        val notice = if (isZh) "已转接至 ${target.name}" else "Transferred to ${target.name}"
        if (liveTurns.lastOrNull()?.text != notice) {
            liveTurns.add(
                LiveVoiceTurn(
                    id = "xfer-${System.currentTimeMillis()}-${liveTurns.size}",
                    role = "assistant",
                    text = notice,
                    timestampMs = System.currentTimeMillis()
                )
            )
        }
        if (!greeting.isNullOrBlank() && liveTurns.lastOrNull()?.text != greeting) {
            liveTurns.add(
                LiveVoiceTurn(
                    id = "xgreet-${System.currentTimeMillis()}-${liveTurns.size}",
                    role = "assistant",
                    text = greeting,
                    timestampMs = System.currentTimeMillis()
                )
            )
        }
    }

    fun transferCallTo(target: AgentSummary, reason: String?) {
        if (transferringCall || target.id == currentAgent.id) return
        transferringCall = true
        val snapshotTurns = liveTurns.map { t ->
            VoiceCallTurn(
                id = t.id,
                speaker = t.role,
                text = t.text,
                atMs = t.timestampMs,
                timestampMs = t.timestampMs
            )
        }
        scope.launch {
            runCatching {
                repository.api.transferVoiceCall(
                    callId = callId,
                    fromAgentId = currentAgent.id,
                    toAgentId = target.id,
                    reason = reason,
                    turns = snapshotTurns
                )
            }.onSuccess { res ->
                haptics.confirm()
                showTransferSheet = false
                handleTransferredEvent(
                    toAgentId = res.toAgentId.ifBlank { target.id },
                    toAgentName = res.toAgentName.ifBlank { target.name },
                    greeting = res.handoffGreeting
                )
                Toast.makeText(
                    context,
                    if (isZh) "已转接至 ${target.name}" else "Transferred to ${target.name}",
                    Toast.LENGTH_SHORT
                ).show()
            }.onFailure { err ->
                haptics.reject()
                Toast.makeText(
                    context,
                    err.message ?: if (isZh) "转接失败" else "Transfer failed",
                    Toast.LENGTH_SHORT
                ).show()
            }
            transferringCall = false
        }
    }

    // Foreground microphone service & notification actions
    DisposableEffect(agent.id, hasPermission) {
        VoiceCallService.setActionListener(object : VoiceCallService.ActionListener {
            override fun onToggleMute() {
                scope.launch(Dispatchers.Main) {
                    applyMutedState(!isMuted)
                }
            }

            override fun onEndCall() {
                scope.launch(Dispatchers.Main) { triggerHangup() }
            }
        })
        if (hasPermission) {
            VoiceCallService.start(context, agent.id, agent.name.ifBlank { agent.id }, callStartedAtMs)
        }
        onDispose {
            VoiceCallService.stop(context)
        }
    }

    val latestBotCaption = liveTurns.lastOrNull { it.role != "user" && it.text.isNotBlank() }?.text
    LaunchedEffect(isMuted, phase, hasPermission, latestBotCaption, currentAgent.id, currentAgent.name) {
        if (hasPermission && (phase == VoiceCallPhase.LIVE || phase == VoiceCallPhase.RECONNECTING)) {
            val status = when {
                phase == VoiceCallPhase.RECONNECTING -> if (isZh) "语音重连中…" else "Reconnecting…"
                isMuted -> if (isZh) "麦克风已静音" else "Microphone muted"
                else -> if (isZh) "实时语音通话中" else "Voice call active"
            }
            VoiceCallService.updateStatus(
                context,
                currentAgent.id,
                currentAgent.name.ifBlank { currentAgent.id },
                status,
                isMuted,
                latestBotCaption,
                callStartedAtMs
            )
        }
    }

    LaunchedEffect(phase) {
        if (phase == VoiceCallPhase.LIVE || phase == VoiceCallPhase.RECONNECTING) {
            while (isActive) {
                delay(1000L)
                if (phase == VoiceCallPhase.LIVE) {
                    elapsedSec++
                    if (elapsedSec % 5 == 0) {
                        val turnsSnapshot = liveTurns.map { t ->
                            VoiceCallTurn(
                                id = t.id,
                                speaker = t.role,
                                text = t.text,
                                atMs = t.timestampMs,
                                timestampMs = t.timestampMs
                            )
                        }
                        repository.checkpointActiveVoiceCall(
                            agentId = agent.id,
                            agentName = agent.name.ifBlank { agent.id },
                            callId = callId,
                            startedAtMs = callStartedAtMs,
                            turns = turnsSnapshot
                        )
                    }
                }
            }
        }
    }

    LaunchedEffect(liveTurns.size, phase) {
        if ((phase == VoiceCallPhase.LIVE || phase == VoiceCallPhase.RECONNECTING) &&
            !userEndedCall &&
            !receiptRecorded &&
            liveTurns.isNotEmpty()
        ) {
            val turnsSnapshot = liveTurns.map { t ->
                VoiceCallTurn(
                    id = t.id,
                    speaker = t.role,
                    text = t.text,
                    atMs = t.timestampMs,
                    timestampMs = t.timestampMs
                )
            }
            repository.checkpointActiveVoiceCall(
                agentId = agent.id,
                agentName = agent.name.ifBlank { agent.id },
                callId = callId,
                startedAtMs = callStartedAtMs,
                turns = turnsSnapshot
            )
        }
    }

    // AudioFocus + CommunicationDevice + Persistent Playback session lifecycle (decoupled from reconnectAttempt)
    DisposableEffect(agent.id) {
        val sampleRate = VOICE_SAMPLE_RATE_HZ
        val audioAttrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()

        val audioMgr = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        var focusRequest: AudioFocusRequest? = null
        val focusListener = AudioManager.OnAudioFocusChangeListener { change ->
            scope.launch(Dispatchers.Main) {
                val next = reduceAudioFocusChange(audioFocusState.copy(isMuted = isMuted), change)
                audioFocusState = next
                if (next.isMuted != isMuted) {
                    applyMutedState(next.isMuted, pausedByFocusLoss = next.pausedByFocusLoss)
                }
                if (next.pausedByFocusLoss) {
                    runCatching { mediaPlayerRef.value?.pause() }
                    runCatching { audioTrackRef.value?.pause() }
                } else {
                    val vol = if (next.isDucking) 0.25f else 1.0f
                    runCatching { mediaPlayerRef.value?.setVolume(vol, vol) }
                    runCatching { audioTrackRef.value?.setVolume(vol) }
                    if (change == AudioManager.AUDIOFOCUS_GAIN) {
                        runCatching { mediaPlayerRef.value?.start() }
                        runCatching { audioTrackRef.value?.play() }
                    }
                }
            }
        }

        // Request audio focus & apply communication routing BEFORE creating AudioTrack
        // so Android 12+ routes playback to the active speaker/earpiece/Bluetooth/wired device.
        runCatching {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                focusRequest = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT_EXCLUSIVE)
                    .setAudioAttributes(audioAttrs)
                    .setAcceptsDelayedFocusGain(false)
                    .setOnAudioFocusChangeListener(focusListener)
                    .build()
                focusRequest?.let { audioMgr?.requestAudioFocus(it) }
            }
            audioMgr?.mode = AudioManager.MODE_IN_COMMUNICATION
            val btConnected = hasBluetoothCommunicationDevice(audioMgr)
            val wiredConnected = hasWiredCommunicationDevice(audioMgr)
            bluetoothAvailable = btConnected
            wiredAvailable = wiredConnected
            val initialRoute = when {
                btConnected -> VoiceAudioRoute.BLUETOOTH
                wiredConnected -> VoiceAudioRoute.EARPIECE
                else -> audioRoute
            }
            audioRoute = initialRoute
            applyAudioRoutingCompat(audioMgr, initialRoute)
        }

        val audioRoutingHandler = Handler(Looper.getMainLooper())
        fun applyDynamicAudioState(btConnected: Boolean, wiredConnected: Boolean) {
            val current = VoiceAudioRoutingState(
                route = audioRoute,
                bluetoothAvailable = bluetoothAvailable,
                wiredAvailable = wiredAvailable
            )
            val next = resolveAudioRouteOnDeviceChange(
                current = current,
                btConnected = btConnected,
                wiredConnected = wiredConnected
            )
            bluetoothAvailable = next.bluetoothAvailable
            wiredAvailable = next.wiredAvailable
            if (current.route == VoiceAudioRoute.BLUETOOTH && next.route != VoiceAudioRoute.BLUETOOTH) {
                clearAudioRoutingCompat(audioMgr)
            }
            if (next.route != current.route) {
                audioRoute = next.route
                applyAudioRoutingCompat(audioMgr, next.route)
            }
        }

        val audioDeviceCallback = object : AudioDeviceCallback() {
            override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) {
                if (addedDevices.any {
                        isBluetoothCommunicationDeviceType(it.type) ||
                            isWiredCommunicationDeviceType(it.type)
                    }
                ) {
                    applyDynamicAudioState(
                        btConnected = hasBluetoothCommunicationDevice(audioMgr),
                        wiredConnected = hasWiredCommunicationDevice(audioMgr)
                    )
                }
            }

            override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) {
                if (removedDevices.any {
                        isBluetoothCommunicationDeviceType(it.type) ||
                            isWiredCommunicationDeviceType(it.type)
                    }
                ) {
                    applyDynamicAudioState(
                        btConnected = hasBluetoothCommunicationDevice(audioMgr),
                        wiredConnected = hasWiredCommunicationDevice(audioMgr)
                    )
                }
            }
        }
        var audioDeviceCallbackRegistered = false
        if (audioMgr != null) {
            runCatching {
                audioMgr.registerAudioDeviceCallback(audioDeviceCallback, audioRoutingHandler)
                audioDeviceCallbackRegistered = true
            }
        }

        var legacyAudioRoutingReceiver: BroadcastReceiver? = null
        var scoEverConnected = false
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S && audioMgr != null) {
            val receiver = object : BroadcastReceiver() {
                override fun onReceive(ctx: Context?, intent: Intent?) {
                    when (intent?.action) {
                        AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED -> {
                            val state = intent.getIntExtra(
                                AudioManager.EXTRA_SCO_AUDIO_STATE,
                                AudioManager.ERROR
                            )
                            if (state == AudioManager.SCO_AUDIO_STATE_CONNECTED) {
                                scoEverConnected = true
                                applyDynamicAudioState(
                                    btConnected = true,
                                    wiredConnected = hasWiredCommunicationDevice(audioMgr)
                                )
                            } else if ((state == AudioManager.SCO_AUDIO_STATE_DISCONNECTED ||
                                    state == AudioManager.SCO_AUDIO_STATE_ERROR) &&
                                !isInitialStickyBroadcast
                            ) {
                                val btStillPresent = state != AudioManager.SCO_AUDIO_STATE_ERROR &&
                                    hasBluetoothCommunicationDevice(audioMgr)
                                if (!btStillPresent || (scoEverConnected && audioRoute == VoiceAudioRoute.BLUETOOTH)) {
                                    scoEverConnected = false
                                    clearAudioRoutingCompat(audioMgr)
                                    applyDynamicAudioState(
                                        btConnected = false,
                                        wiredConnected = hasWiredCommunicationDevice(audioMgr)
                                    )
                                }
                            }
                        }
                        AudioManager.ACTION_HEADSET_PLUG -> {
                            val plugged = intent.getIntExtra("state", -1) == 1
                            applyDynamicAudioState(
                                btConnected = hasBluetoothCommunicationDevice(audioMgr),
                                wiredConnected = plugged
                            )
                        }
                    }
                }
            }
            val filter = IntentFilter().apply {
                addAction(AudioManager.ACTION_SCO_AUDIO_STATE_UPDATED)
                addAction(AudioManager.ACTION_HEADSET_PLUG)
            }
            runCatching {
                ContextCompat.registerReceiver(
                    context,
                    receiver,
                    filter,
                    ContextCompat.RECEIVER_NOT_EXPORTED
                )
                legacyAudioRoutingReceiver = receiver
            }
        }

        val track = runCatching {
            val minPlayBuf = AudioTrack.getMinBufferSize(
                sampleRate,
                AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT
            )
            AudioTrack.Builder()
                .setAudioAttributes(audioAttrs)
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(sampleRate)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build()
                )
                .setBufferSizeInBytes(maxOf(minPlayBuf * 2, sampleRate))
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build()
                .also {
                    it.setVolume(1.0f)
                    it.play()
                }
        }.getOrNull()
        audioTrackWrittenFramesRef.longValue = 0L
        audioTrackRef.value = track

        val pcmQueueConsumerJob = scope.launch(Dispatchers.IO) {
            while (isActive) {
                val (chunkGen, pcm) = pcmChunkQueue.receive()
                if (phase == VoiceCallPhase.ENDING || userEndedCall) break
                if (!audioQueueGate.shouldPlay(chunkGen) || pcm.isEmpty()) continue
                val activeTrack = audioTrackRef.value ?: continue
                pcmConsumingRef.value = true
                try {
                    if (activeTrack.playState != AudioTrack.PLAYSTATE_PLAYING) {
                        runCatching { activeTrack.play() }
                    }
                    val written = runCatching { activeTrack.write(pcm, 0, pcm.size) }.getOrDefault(0)
                    if (written > 0) {
                        audioTrackWrittenFramesRef.longValue += (written / 2).toLong()
                        playedAudioBytesRef.longValue += written.toLong()
                        val frameRms = computePcm16Rms(pcm, written)
                        scope.launch(Dispatchers.Main) {
                            activity = VoiceCallActivity.AGENT_SPEAKING
                            speakerRmsLevel = frameRms
                            pushWaveformSample(frameRms)
                        }
                    }
                    if (pcmChunkQueue.isEmpty && audioChunkQueue.isEmpty && responseDoneForCurrentIdRef.value) {
                        val targetFrames = audioTrackWrittenFramesRef.longValue
                        audioTrackDrainingRef.value = true
                        try {
                            awaitAudioTrackDrain(
                                track = activeTrack,
                                targetFrames = targetFrames,
                                sampleRate = sampleRate,
                                shouldContinue = {
                                    isActive &&
                                        audioQueueGate.shouldPlay(chunkGen) &&
                                        phase != VoiceCallPhase.ENDING &&
                                        !userEndedCall &&
                                        pcmChunkQueue.isEmpty &&
                                        audioChunkQueue.isEmpty
                                }
                            )
                        } finally {
                            audioTrackDrainingRef.value = false
                        }
                        if (pcmChunkQueue.isEmpty && audioChunkQueue.isEmpty && audioQueueGate.shouldPlay(chunkGen)) {
                            scope.launch(Dispatchers.Main) {
                                sendPlaybackDoneIfNeeded(wsRef.value)
                                speakerRmsLevel = 0f
                                if (activity == VoiceCallActivity.AGENT_SPEAKING) {
                                    activity = VoiceCallActivity.QUIET
                                }
                            }
                        }
                    }
                } finally {
                    pcmConsumingRef.value = false
                }
            }
        }

        val audioQueueConsumerJob = scope.launch {
            while (isActive) {
                val chunk = audioChunkQueue.receive()
                if (phase == VoiceCallPhase.ENDING || userEndedCall) break
                val chunkGen = chunk.generation
                if (!audioQueueGate.shouldPlay(chunkGen) || chunk.bytes.isEmpty()) continue
                val chunkJob = launch {
                    var localMp: MediaPlayer? = null
                    try {
                        withVoiceLiveTempFile(context.cacheDir, chunk.ext, chunk.bytes) { file ->
                            if (!audioQueueGate.shouldPlay(chunkGen) || phase == VoiceCallPhase.ENDING || userEndedCall) {
                                return@withVoiceLiveTempFile
                            }

                            val decodedOk = withContext(Dispatchers.IO) {
                                playFileAsPcmWithRealRms(
                                    file = file,
                                    sharedTrack = audioTrackRef.value,
                                    onSharedTrackFramesWritten = { frames ->
                                        audioTrackWrittenFramesRef.longValue += frames
                                    },
                                    shouldContinue = {
                                        isActive &&
                                            audioQueueGate.shouldPlay(chunkGen) &&
                                            phase != VoiceCallPhase.ENDING &&
                                            !userEndedCall
                                    },
                                    onPlaybackStarted = {
                                        scope.launch(Dispatchers.Main) { activity = VoiceCallActivity.AGENT_SPEAKING }
                                    },
                                    onPcmPlayed = { eq24kBytes, rms ->
                                        playedAudioBytesRef.longValue += eq24kBytes
                                        scope.launch(Dispatchers.Main) {
                                            speakerRmsLevel = rms
                                            pushWaveformSample(rms)
                                        }
                                    }
                                )
                            }

                            if (decodedOk) {
                                return@withVoiceLiveTempFile
                            }

                            if (!audioQueueGate.shouldPlay(chunkGen) || phase == VoiceCallPhase.ENDING || userEndedCall) {
                                return@withVoiceLiveTempFile
                            }

                            // Suspending MediaPlayer fallback so sequential sentence chunks NEVER overlap
                            runCatching { mediaPlayerRef.value?.stop() }
                            runCatching { mediaPlayerRef.value?.release() }
                            mediaPlayerRef.value = null
                            val attrs = AudioAttributes.Builder()
                                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                                .build()
                            val mp = withContext(Dispatchers.IO) {
                                MediaPlayer().apply {
                                    setAudioAttributes(attrs)
                                    setDataSource(file.absolutePath)
                                    prepare()
                                }.also { prepared ->
                                    localMp = prepared
                                }
                            }
                            mediaPlayerRef.value = mp
                            activity = VoiceCallActivity.AGENT_SPEAKING
                            suspendCancellableCoroutine<Unit> { cont ->
                                mp.setOnCompletionListener { finished ->
                                    runCatching { finished.release() }
                                    runCatching { file.delete() }
                                    if (mediaPlayerRef.value === finished) mediaPlayerRef.value = null
                                    if (localMp === finished) localMp = null
                                    if (cont.isActive) cont.resume(Unit)
                                }
                                mp.setOnErrorListener { failed, _, _ ->
                                    runCatching { failed.release() }
                                    runCatching { file.delete() }
                                    if (mediaPlayerRef.value === failed) mediaPlayerRef.value = null
                                    if (localMp === failed) localMp = null
                                    if (cont.isActive) cont.resume(Unit)
                                    true
                                }
                                cont.invokeOnCancellation {
                                    runCatching { mp.stop() }
                                    runCatching { mp.release() }
                                    runCatching { file.delete() }
                                    if (mediaPlayerRef.value === mp) mediaPlayerRef.value = null
                                    if (localMp === mp) localMp = null
                                }
                                mp.start()
                            }
                        }
                    } catch (ce: CancellationException) {
                        throw ce
                    } catch (_: Throwable) {
                        // Best-effort voice chunk playback
                    } finally {
                        localMp?.let { mp ->
                            if (mediaPlayerRef.value === mp) {
                                mediaPlayerRef.value = null
                            }
                            runCatching { mp.release() }
                        }
                    }
                }
                mp3PlaybackJobRef.value = chunkJob
                chunkJob.join()
                if (mp3PlaybackJobRef.value === chunkJob) {
                    mp3PlaybackJobRef.value = null
                }
                if (audioChunkQueue.isEmpty && pcmChunkQueue.isEmpty && (responseDoneForCurrentIdRef.value || !audioQueueGate.shouldPlay(chunkGen))) {
                    if (responseDoneForCurrentIdRef.value && audioQueueGate.shouldPlay(chunkGen)) {
                        val targetFrames = audioTrackWrittenFramesRef.longValue
                        audioTrackDrainingRef.value = true
                        try {
                            withContext(Dispatchers.IO) {
                                awaitAudioTrackDrain(
                                    track = audioTrackRef.value,
                                    targetFrames = targetFrames,
                                    sampleRate = sampleRate,
                                    shouldContinue = {
                                        isActive &&
                                            audioQueueGate.shouldPlay(chunkGen) &&
                                            phase != VoiceCallPhase.ENDING &&
                                            !userEndedCall &&
                                            audioChunkQueue.isEmpty &&
                                            pcmChunkQueue.isEmpty
                                    }
                                )
                            }
                        } finally {
                            audioTrackDrainingRef.value = false
                        }
                        if (audioChunkQueue.isEmpty && pcmChunkQueue.isEmpty && audioQueueGate.shouldPlay(chunkGen)) {
                            sendPlaybackDoneIfNeeded(wsRef.value)
                            speakerRmsLevel = 0f
                            if (activity == VoiceCallActivity.AGENT_SPEAKING) {
                                activity = VoiceCallActivity.QUIET
                            }
                        }
                    } else {
                        speakerRmsLevel = 0f
                        if (activity == VoiceCallActivity.AGENT_SPEAKING) {
                            activity = VoiceCallActivity.QUIET
                        }
                    }
                }
            }
        }

        onDispose {
            if (audioDeviceCallbackRegistered) {
                runCatching { audioMgr?.unregisterAudioDeviceCallback(audioDeviceCallback) }
            }
            legacyAudioRoutingReceiver?.let { receiver ->
                runCatching { context.unregisterReceiver(receiver) }
            }
            remoteHangupJobRef.value?.cancel()
            remoteHangupJobRef.value = null
            remoteHangupEndingRef.value = null
            audioQueueGate.advanceGeneration()
            cancelledResponseTracker.reset()
            audioChunkQueue.drain()
            pcmChunkQueue.drain()
            val pendingMp3Job = mp3PlaybackJobRef.value
            mp3PlaybackJobRef.value = null
            pendingMp3Job?.cancel()
            audioQueueConsumerJob.cancel()
            pcmQueueConsumerJob.cancel()
            audioTrackRef.value = null
            val pendingMediaPlayer = mediaPlayerRef.value
            mediaPlayerRef.value = null
            runCatching {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    focusRequest?.let { audioMgr?.abandonAudioFocusRequest(it) }
                }
                clearAudioRoutingCompat(audioMgr)
                audioMgr?.mode = AudioManager.MODE_NORMAL
            }
            // Join IO audio writer coroutines before stopping/releasing AudioTrack to avoid concurrent write/release crashes.
            CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
                joinWritersAndReleaseAudioTrack(
                    writerJobs = listOf(pcmQueueConsumerJob, audioQueueConsumerJob, pendingMp3Job),
                    onRelease = {
                        runCatching { pendingMediaPlayer?.stop() }
                        runCatching { pendingMediaPlayer?.release() }
                        runCatching {
                            track?.stop()
                            track?.release()
                        }
                    }
                )
            }
        }
    }

    // WebSocket session lifecycle (reconnects independently without tearing down AudioTrack/AudioFocus)
    DisposableEffect(agent.id, wsConnectionGeneration) {
        val sampleRate = VOICE_SAMPLE_RATE_HZ
        val effectDisposed = AtomicBoolean(false)
        val wsJob = scope.launch(Dispatchers.IO) {
            try {
                if (reconnectAttempt > 0) {
                    delay(1000L * reconnectAttempt)
                }
                if (effectDisposed.get() || userEndedCall) return@launch
                val pendingInc = controller.consumePendingIncomingCallId()
                val session = repository.createVoiceSessionWithPreference(agent.id, incomingCallId = pendingInc)
                val baseGateway = repository.api.resolveGatewayUrl()?.trimEnd('/')
                    ?.takeIf { it.isNotBlank() }
                    ?: gatewayUrl?.trimEnd('/')?.takeIf { it.isNotBlank() }
                    ?: GatewayEndpointRouter.resolveGatewayBaseUrl(context)?.trimEnd('/')?.takeIf { it.isNotBlank() }
                    .orEmpty()
                val extraAllowedOrigins = if (
                    CoilImageAuthPolicy.isKnownTailcatLoopback(context, baseGateway) ||
                    Storage.isTailcatEnabled(context)
                ) {
                    CoilImageAuthPolicy.pairedAllowedOrigins(context, baseGateway)
                } else {
                    emptyList()
                }
                val wsUrl = resolveValidatedVoiceWebsocketUrl(
                    rawWebsocketUrl = session.websocketUrl,
                    resolvedGatewayUrl = baseGateway,
                    extraAllowedOrigins = extraAllowedOrigins
                ) ?: throw InvalidVoiceSessionException(
                    if (isZh) "语音会话地址无效或存在安全风险" else "Invalid or untrusted voice WebSocket URL"
                )
                val clientSecret = session.clientSecret.trim()
                if (!isValidVoiceClientSecret(clientSecret)) {
                    throw InvalidVoiceSessionException(
                        if (isZh) "语音会话凭证无效" else "Invalid voice session credentials"
                    )
                }

                val req = Request.Builder()
                    .url(wsUrl)
                    .header("Sec-WebSocket-Protocol", "xai-client-secret.$clientSecret")
                    .build()

                val ws = repository.api.okHttpClient.newWebSocket(req, object : WebSocketListener() {
                    override fun onOpen(webSocket: WebSocket, response: Response) {
                        if (effectDisposed.get() || userEndedCall) {
                            runCatching { webSocket.close(1000, "Call disposed") }
                            return
                        }
                        // Assign wsRef.value synchronously inside onOpen BEFORE transitioning phase to LIVE
                        // so mic capture and turn senders never observe LIVE with a null WebSocket.
                        wsRef.value = webSocket
                        runCatching {
                            webSocket.send(
                                buildJsonObject {
                                    put("type", "session.update")
                                    putJsonObject("session") {
                                        if (!selectedVoiceId.isNullOrBlank()) put("voice", selectedVoiceId)
                                        put("speed", selectedSpeed)
                                        if (selectedLanguage != "auto") put("language", selectedLanguage)
                                        val pacing = selectedVadPacing
                                        if (pacing.silenceMs != null) {
                                            putJsonObject("turn_detection") {
                                                put("type", "server_vad")
                                                put("silence_duration_ms", pacing.silenceMs)
                                            }
                                        } else {
                                            put("turn_detection", JsonNull)
                                        }
                                    }
                                }.toString()
                            )
                        }
                        scope.launch(Dispatchers.Main) {
                            if (effectDisposed.get() || userEndedCall) return@launch
                            wsRef.value = webSocket
                            reconnectAttempt = 0
                            phase = VoiceCallPhase.LIVE
                            activity = VoiceCallActivity.QUIET
                            errorLine = null
                            if (!connectFeedbackPlayed) {
                                connectFeedbackPlayed = true
                                haptics.confirm()
                                scope.launch(Dispatchers.IO) { playVoiceCallChime(isConnect = true) }
                            }
                        }
                    }

                    override fun onMessage(webSocket: WebSocket, text: String) {
                        if (effectDisposed.get() || userEndedCall) return
                        runCatching {
                            val obj = Json.parseToJsonElement(text).jsonObject
                            val type = obj["type"]?.jsonPrimitive?.contentOrNull.orEmpty()
                            scope.launch(Dispatchers.Main) {
                                if (effectDisposed.get() || userEndedCall) return@launch
                                when (type) {
                                    "session.created", "session.updated" -> {
                                        phase = VoiceCallPhase.LIVE
                                        errorLine = null
                                    }
                                    "input_audio_buffer.speech_started" -> {
                                        if (activity == VoiceCallActivity.AGENT_SPEAKING ||
                                            playedAudioBytesRef.longValue > 0L ||
                                            !currentResponseItemIdRef.value.isNullOrBlank()
                                        ) {
                                            performBargeIn(webSocket)
                                        }
                                        activity = VoiceCallActivity.CALLER_SPEAKING
                                    }
                                    "input_audio_buffer.speech_stopped" -> {
                                        vadRef.reset()
                                        hasUncommittedSpeech = false
                                        activity = VoiceCallActivity.AGENT_THINKING
                                    }
                                    "conversation.item.input_audio_transcription.completed" -> {
                                        val trText = obj["transcript"]?.jsonPrimitive?.contentOrNull.orEmpty().trim()
                                        if (trText.isNotBlank()) {
                                            commitPendingAssistantTranscriptIfNeeded()
                                            userSubtitleLine = trText
                                            val lastTurn = liveTurns.lastOrNull()
                                            if (lastTurn == null || lastTurn.role != "user" || lastTurn.text != trText) {
                                                liveTurns.add(
                                                    LiveVoiceTurn(
                                                        id = "u-${System.currentTimeMillis()}-${liveTurns.size}",
                                                        role = "user",
                                                        text = trText,
                                                        timestampMs = System.currentTimeMillis()
                                                    )
                                                )
                                            }
                                            activity = VoiceCallActivity.AGENT_THINKING
                                        }
                                    }
                                    "response.created" -> {
                                        commitPendingAssistantTranscriptIfNeeded()
                                        val respId = obj["response"]?.jsonObject?.get("id")?.jsonPrimitive?.contentOrNull
                                        cancelledResponseTracker.onResponseCreated(respId)
                                        currentResponseIdRef.value = respId
                                        receivedMp3RespIdRef.value = null
                                        receivedAudioRespIdRef.value = null
                                        responseDoneForCurrentIdRef.value = false
                                        playedAudioBytesRef.longValue = 0L
                                        currentResponseItemIdRef.value = null
                                        playbackDoneItemIdRef.value = null
                                        activity = VoiceCallActivity.AGENT_THINKING
                                    }
                                    "response.output_item.added" -> {
                                        val respId = obj["response_id"]?.jsonPrimitive?.contentOrNull
                                        val itemObj = obj["item"] as? JsonObject
                                        val id = itemObj?.get("id")?.jsonPrimitive?.contentOrNull
                                            ?: obj["item_id"]?.jsonPrimitive?.contentOrNull
                                        if (cancelledResponseTracker.shouldIgnore(respId, id)) return@launch
                                        if (!id.isNullOrBlank()) {
                                            currentResponseItemIdRef.value = id
                                        }
                                    }
                                    "response.audio_transcript.delta", "response.output_audio_transcript.delta", "response.text.delta", "response.output_text.delta" -> {
                                        val respId = obj["response_id"]?.jsonPrimitive?.contentOrNull
                                        val itemId = obj["item_id"]?.jsonPrimitive?.contentOrNull
                                        if (cancelledResponseTracker.shouldIgnore(respId, itemId)) return@launch
                                        activity = VoiceCallActivity.AGENT_SPEAKING
                                        val delta = obj["delta"]?.jsonPrimitive?.contentOrNull.orEmpty()
                                        transcriptLine += delta
                                    }
                                    "response.audio_transcript.done", "response.output_audio_transcript.done", "response.text.done", "response.output_text.done" -> {
                                        val respId = obj["response_id"]?.jsonPrimitive?.contentOrNull
                                        val itemId = obj["item_id"]?.jsonPrimitive?.contentOrNull
                                        if (cancelledResponseTracker.shouldIgnore(respId, itemId)) return@launch
                                        val finalChunk = (
                                            obj["transcript"]?.jsonPrimitive?.contentOrNull
                                                ?: obj["text"]?.jsonPrimitive?.contentOrNull
                                            ).orEmpty().trim()
                                        if (finalChunk.isNotBlank()) {
                                            transcriptLine = finalChunk
                                        }
                                    }
                                    "response.audio.mp3" -> {
                                        val respId = obj["response_id"]?.jsonPrimitive?.contentOrNull
                                        val itemId = obj["item_id"]?.jsonPrimitive?.contentOrNull
                                        if (cancelledResponseTracker.shouldIgnore(respId, itemId)) return@launch
                                        val b64 = obj["audio"]?.jsonPrimitive?.contentOrNull
                                        val mime = obj["mimeType"]?.jsonPrimitive?.contentOrNull ?: "audio/mpeg"
                                        if (!b64.isNullOrBlank()) {
                                            val effectiveRespId = respId ?: currentResponseIdRef.value ?: "mp3"
                                            receivedMp3RespIdRef.value = effectiveRespId
                                            receivedAudioRespIdRef.value = effectiveRespId
                                            val bytes = Base64.decode(b64, Base64.DEFAULT)
                                            val ext = if (mime.contains("wav", ignoreCase = true)) "wav" else "mp3"
                                            playSynthesizedAudio(bytes, ext, effectiveRespId)
                                        }
                                    }
                                    "response.audio.delta", "response.output_audio.delta" -> {
                                        val respId = obj["response_id"]?.jsonPrimitive?.contentOrNull
                                        val itemId = obj["item_id"]?.jsonPrimitive?.contentOrNull
                                        if (cancelledResponseTracker.shouldIgnore(respId, itemId)) return@launch
                                        if (respId != null && respId == receivedMp3RespIdRef.value) {
                                            return@launch
                                        }
                                        if (!itemId.isNullOrBlank()) currentResponseItemIdRef.value = itemId
                                        val b64 = obj["delta"]?.jsonPrimitive?.contentOrNull ?: obj["audio"]?.jsonPrimitive?.contentOrNull ?: return@launch
                                        val pcm = Base64.decode(b64, Base64.DEFAULT)
                                        if (pcm.any { it.toInt() != 0 }) {
                                            receivedAudioRespIdRef.value = respId ?: currentResponseIdRef.value ?: "pcm"
                                            activity = VoiceCallActivity.AGENT_SPEAKING
                                            pcmChunkQueue.trySend(audioQueueGate.currentGeneration() to pcm)
                                        }
                                    }
                                    "response.done" -> {
                                        val respObj = obj["response"]?.jsonObject
                                        val respId = respObj?.get("id")?.jsonPrimitive?.contentOrNull
                                            ?: obj["response_id"]?.jsonPrimitive?.contentOrNull
                                            ?: currentResponseIdRef.value
                                        val itemId = obj["item_id"]?.jsonPrimitive?.contentOrNull
                                        if (cancelledResponseTracker.shouldIgnore(respId, itemId)) return@launch
                                        val status = respObj?.get("status")?.jsonPrimitive?.contentOrNull
                                        if (status == "failed") {
                                            cancelledResponseTracker.markCancelled(respId, itemId)
                                            transcriptLine = ""
                                            if (respId == null || respId == currentResponseIdRef.value) {
                                                currentResponseIdRef.value = null
                                                currentResponseItemIdRef.value = null
                                            }
                                            speakerRmsLevel = 0f
                                            activity = VoiceCallActivity.QUIET
                                            return@launch
                                        }
                                        responseDoneForCurrentIdRef.value = true
                                        val replyText = transcriptLine.trim()
                                        commitPendingAssistantTranscriptIfNeeded()
                                        val alreadyHadAudio = receivedMp3RespIdRef.value == respId ||
                                            receivedAudioRespIdRef.value == respId ||
                                            playedAudioBytesRef.longValue > 0L ||
                                            !pcmChunkQueue.isEmpty ||
                                            mediaPlayerRef.value != null ||
                                            mp3PlaybackJobRef.value?.isActive == true
                                        if (replyText.isNotBlank() && !alreadyHadAudio) {
                                            fallbackTtsPendingRef.value = true
                                            scope.launch {
                                                try {
                                                    runCatching {
                                                        val (bytes, ct) = repository.api.synthesizeSpeech(
                                                            text = replyText,
                                                            voiceId = selectedVoiceId,
                                                            agentId = agent.id
                                                        )
                                                        val ext = if (ct.contains("wav", ignoreCase = true)) "wav" else "mp3"
                                                        playSynthesizedAudio(bytes, ext, respId.orEmpty())
                                                    }
                                                } finally {
                                                    fallbackTtsPendingRef.value = false
                                                    if (!hasPendingAudioPlayback()) {
                                                        sendPlaybackDoneIfNeeded(webSocket)
                                                    }
                                                }
                                            }
                                        } else if (audioChunkQueue.isEmpty &&
                                            pcmChunkQueue.isEmpty &&
                                            !pcmConsumingRef.value &&
                                            !audioTrackDrainingRef.value &&
                                            !fallbackTtsPendingRef.value &&
                                            mediaPlayerRef.value == null &&
                                            mp3PlaybackJobRef.value?.isActive != true
                                        ) {
                                            val doneGen = audioQueueGate.currentGeneration()
                                            val targetFrames = audioTrackWrittenFramesRef.longValue
                                            val hadPlayed = playedAudioBytesRef.longValue > 0L
                                            if (hadPlayed && audioTrackRef.value != null) {
                                                audioTrackDrainingRef.value = true
                                                scope.launch(Dispatchers.IO) {
                                                    try {
                                                        awaitAudioTrackDrain(
                                                            track = audioTrackRef.value,
                                                            targetFrames = targetFrames,
                                                            sampleRate = sampleRate,
                                                            shouldContinue = {
                                                                isActive &&
                                                                    audioQueueGate.shouldPlay(doneGen) &&
                                                                    phase != VoiceCallPhase.ENDING &&
                                                                    !userEndedCall &&
                                                                    audioChunkQueue.isEmpty &&
                                                                    pcmChunkQueue.isEmpty
                                                            }
                                                        )
                                                    } finally {
                                                        audioTrackDrainingRef.value = false
                                                    }
                                                    if (audioQueueGate.shouldPlay(doneGen) && audioChunkQueue.isEmpty && pcmChunkQueue.isEmpty) {
                                                        launch(Dispatchers.Main) {
                                                            sendPlaybackDoneIfNeeded(webSocket)
                                                            speakerRmsLevel = 0f
                                                            if (activity == VoiceCallActivity.AGENT_SPEAKING) {
                                                                activity = VoiceCallActivity.QUIET
                                                            }
                                                        }
                                                    }
                                                }
                                            } else {
                                                sendPlaybackDoneIfNeeded(webSocket)
                                                speakerRmsLevel = 0f
                                                activity = VoiceCallActivity.QUIET
                                            }
                                        }
                                    }
                                    "response.cancelled" -> {
                                        val respId = obj["response"]?.jsonObject?.get("id")?.jsonPrimitive?.contentOrNull
                                            ?: obj["response_id"]?.jsonPrimitive?.contentOrNull
                                            ?: currentResponseIdRef.value
                                        val itemId = obj["item_id"]?.jsonPrimitive?.contentOrNull
                                            ?: currentResponseItemIdRef.value
                                        cancelledResponseTracker.markCancelled(respId, itemId)
                                        commitPendingAssistantTranscriptIfNeeded()
                                        if (respId == null || respId == currentResponseIdRef.value) {
                                            currentResponseIdRef.value = null
                                            currentResponseItemIdRef.value = null
                                        }
                                        speakerRmsLevel = 0f
                                        if (activity != VoiceCallActivity.CALLER_SPEAKING &&
                                            mediaPlayerRef.value == null &&
                                            mp3PlaybackJobRef.value?.isActive != true &&
                                            pcmChunkQueue.isEmpty
                                        ) {
                                            activity = VoiceCallActivity.QUIET
                                        }
                                    }
                                    "voice.main_thread_update" -> {
                                        val kind = obj["kind"]?.jsonPrimitive?.contentOrNull.orEmpty()
                                        val sum = obj["summary"]?.jsonPrimitive?.contentOrNull?.trim().orEmpty()
                                        val msgText = if (kind == "approval-needed") {
                                            if (isZh) "后台任务需要审批：${sum.ifBlank { "请查看聊天窗口" }}"
                                            else "Background task needs approval: ${sum.ifBlank { "check chat" }}"
                                        } else {
                                            if (isZh) "后台任务已完成${if (sum.isNotBlank()) "：$sum" else ""}"
                                            else "Background task completed${if (sum.isNotBlank()) ": $sum" else ""}"
                                        }
                                        android.widget.Toast.makeText(context, msgText, android.widget.Toast.LENGTH_SHORT).show()
                                    }
                                    "error" -> {
                                        activity = VoiceCallActivity.QUIET
                                        transcriptLine = ""
                                        currentResponseIdRef.value = null
                                        currentResponseItemIdRef.value = null
                                        val errCode = obj["error"]?.jsonObject?.get("code")?.jsonPrimitive?.contentOrNull
                                            ?: obj["code"]?.jsonPrimitive?.contentOrNull
                                            ?: ""
                                        val rawMsg = obj["error"]?.jsonObject?.get("message")?.jsonPrimitive?.contentOrNull
                                            ?: obj["message"]?.jsonPrimitive?.contentOrNull
                                            ?: ""
                                        errorLine = formatVoiceErrorMessage(errCode, rawMsg, isZh)
                                    }
                                    "voice.transferred" -> {
                                        val toId = obj["toAgentId"]?.jsonPrimitive?.contentOrNull.orEmpty()
                                        if (toId.isNotBlank()) {
                                            val toName = obj["toAgentName"]?.jsonPrimitive?.contentOrNull ?: toId
                                            val greeting = obj["handoffGreeting"]?.jsonPrimitive?.contentOrNull
                                            handleTransferredEvent(toId, toName, greeting)
                                        }
                                    }
                                    "voice.ended" -> {
                                        val endedBy = obj["endedBy"]?.jsonPrimitive?.contentOrNull ?: "agent"
                                        val ending = if (endedBy == "agent") "agent-ended" else "remote-closed"
                                        val waitForPlayback = obj["waitForPlayback"]?.jsonPrimitive?.booleanOrNull ?: true
                                        val afterItemId = obj["item_id"]?.jsonPrimitive?.contentOrNull?.takeIf { it.isNotBlank() }
                                        val estimatedAudioMs = obj["estimatedAudioMs"]?.jsonPrimitive?.longOrNull ?: 0L
                                        commitPendingAssistantTranscriptIfNeeded()
                                        remoteHangupEndingRef.value = ending
                                        remoteHangupJobRef.value?.cancel()
                                        val alreadyDrainedAfterItem = afterItemId != null && playbackDoneItemIdRef.value == afterItemId
                                        val shouldWait = waitForPlayback && !alreadyDrainedAfterItem && (
                                            hasPendingAudioPlayback() ||
                                                (afterItemId != null && currentResponseItemIdRef.value == afterItemId && receivedAudioRespIdRef.value != null)
                                            )
                                        val delayMs = if (shouldWait) {
                                            maxOf(15_000L, minOf(60_000L, (estimatedAudioMs * 3L) / 2L + 5_000L))
                                        } else {
                                            350L
                                        }
                                        remoteHangupJobRef.value = scope.launch(Dispatchers.Main) {
                                            delay(delayMs)
                                            finalizeRemoteHangup(
                                                ending = ending,
                                                showToast = ending == "agent-ended"
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }

                    override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                        scope.launch(Dispatchers.Main) {
                            if (effectDisposed.get() || userEndedCall) return@launch
                            activity = VoiceCallActivity.QUIET
                            if (reconnectAttempt < 2) {
                                phase = VoiceCallPhase.RECONNECTING
                                errorLine = null
                                reconnectAttempt += 1
                                wsConnectionGeneration += 1
                            } else {
                                errorLine = t.message?.takeIf { it.isNotBlank() }
                                    ?: if (isZh) "语音连接失败，请检查网络或 Host 语音配置" else "Voice connection failed"
                                phase = VoiceCallPhase.FAILED
                            }
                        }
                    }

                    override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                        scope.launch(Dispatchers.Main) {
                            if (effectDisposed.get() || userEndedCall) return@launch
                            val pendingEnding = remoteHangupEndingRef.value
                            if (pendingEnding != null) {
                                if (!hasPendingAudioPlayback()) {
                                    finalizeRemoteHangup(
                                        ending = pendingEnding,
                                        showToast = pendingEnding == "agent-ended"
                                    )
                                }
                                return@launch
                            }
                            if (code == 1000 && hasPendingAudioPlayback()) {
                                remoteHangupEndingRef.value = "remote-closed"
                                remoteHangupJobRef.value?.cancel()
                                remoteHangupJobRef.value = scope.launch(Dispatchers.Main) {
                                    delay(15_000L)
                                    finalizeRemoteHangup(ending = "remote-closed", showToast = false)
                                }
                                return@launch
                            }
                            activity = VoiceCallActivity.QUIET
                            if (code != 1000 && reconnectAttempt < 2) {
                                phase = VoiceCallPhase.RECONNECTING
                                reconnectAttempt += 1
                                wsConnectionGeneration += 1
                            } else if (phase != VoiceCallPhase.FAILED) {
                                finalizeRemoteHangup(ending = "remote-closed", showToast = false)
                            }
                        }
                    }
                })
                if (effectDisposed.get() || userEndedCall) {
                    runCatching { ws.close(1000, "Call disposed") }
                } else if (wsRef.value == null) {
                    wsRef.value = ws
                }
            } catch (e: InvalidVoiceSessionException) {
                withContext(Dispatchers.Main) {
                    if (effectDisposed.get() || userEndedCall) return@withContext
                    errorLine = e.message?.takeIf { it.isNotBlank() }
                        ?: if (isZh) "语音会话地址无效" else "Invalid voice session endpoint"
                    phase = VoiceCallPhase.FAILED
                }
            } catch (e: Throwable) {
                withContext(Dispatchers.Main) {
                    if (effectDisposed.get() || userEndedCall) return@withContext
                    if (reconnectAttempt < 2) {
                        phase = VoiceCallPhase.RECONNECTING
                        reconnectAttempt += 1
                        wsConnectionGeneration += 1
                    } else {
                        errorLine = e.message?.takeIf { it.isNotBlank() }
                            ?: if (isZh) "语音服务不可用" else "Voice service unavailable"
                        phase = VoiceCallPhase.FAILED
                    }
                }
            }
        }

        onDispose {
            effectDisposed.set(true)
            wsJob.cancel()
            // Do NOT send {"type":"session.close"} here when wsConnectionGeneration increments for an
            // in-place reconnect; final teardown / agent change is handled by DisposableEffect(agent.id).
            when (resolveVoiceWsDisposeAction(wsRef.value != null, userEndedCall, isReconnectDispose = true)) {
                VoiceWsDisposeAction.CLOSE_WITHOUT_SESSION_CLOSE -> {
                    runCatching { wsRef.value?.close(1000, "Reconnecting") }
                }
                VoiceWsDisposeAction.SEND_CLOSE_AND_CLOSE -> {
                    runCatching {
                        wsRef.value?.send(buildJsonObject { put("type", "session.close") }.toString())
                        wsRef.value?.close(1000, "Call disposed")
                    }
                }
                VoiceWsDisposeAction.NO_OP -> Unit
            }
            wsRef.value = null
        }
    }

    // Placed after DisposableEffect(agent.id, wsConnectionGeneration) so Compose disposes this
    // first on final teardown / agent switch, sending session.close before wsRef is cleared.
    DisposableEffect(agent.id) {
        onDispose {
            when (resolveVoiceWsDisposeAction(wsRef.value != null, userEndedCall, isReconnectDispose = false)) {
                VoiceWsDisposeAction.SEND_CLOSE_AND_CLOSE -> {
                    runCatching {
                        wsRef.value?.send(buildJsonObject { put("type", "session.close") }.toString())
                        wsRef.value?.close(1000, "Call disposed")
                    }
                }
                VoiceWsDisposeAction.CLOSE_WITHOUT_SESSION_CLOSE -> {
                    runCatching { wsRef.value?.close(1000, "Call disposed") }
                }
                VoiceWsDisposeAction.NO_OP -> Unit
            }
            wsRef.value = null
        }
    }

    LaunchedEffect(selectedVadPacing) {
        vadRef.updatePacing(selectedVadPacing)
    }

    // Mic capture coroutine with native AEC + AGC + NS + Client Silence VAD + 3s zero-byte stall watchdog
    LaunchedEffect(hasPermission, phase, wsRef.value) {
        if (!hasPermission || phase != VoiceCallPhase.LIVE) return@LaunchedEffect
        val ws = wsRef.value ?: return@LaunchedEffect
        val sampleRate = VOICE_SAMPLE_RATE_HZ
        vadRef.reset()
        runCatching {
            withContext(Dispatchers.IO) {
                streamMicPcmWithEffects(
                    sampleRate = sampleRate,
                    isMutedProvider = { isMuted || remoteHangupEndingRef.value != null },
                    onLevel = { lvl, frameMs ->
                        val effectiveMuted = isMuted || remoteHangupEndingRef.value != null
                        val botSpeaking = activity == VoiceCallActivity.AGENT_SPEAKING ||
                            mediaPlayerRef.value != null ||
                            mp3PlaybackJobRef.value?.isActive == true ||
                            !pcmChunkQueue.isEmpty
                        val vadResult = vadRef.onAudioFrame(lvl, frameMs, effectiveMuted, isBotSpeaking = botSpeaking)
                        scope.launch(Dispatchers.Main) {
                            micRmsLevel = lvl
                            hasUncommittedSpeech = vadRef.hasUncommittedSpeech
                            if (activity == VoiceCallActivity.CALLER_SPEAKING || (!effectiveMuted && vadRef.isSpeechActive)) {
                                pushWaveformSample(lvl)
                            }
                            if (vadResult.speechStarted) {
                                if (activity == VoiceCallActivity.AGENT_SPEAKING ||
                                    playedAudioBytesRef.longValue > 0L ||
                                    !currentResponseItemIdRef.value.isNullOrBlank()
                                ) {
                                    performBargeIn(ws)
                                }
                                activity = VoiceCallActivity.CALLER_SPEAKING
                            } else if (vadResult.speechStoppedCommit) {
                                commitVoiceAudioBuffer(manual = false)
                            } else if ((effectiveMuted || (!vadRef.isSpeechActive && lvl <= 0.03f)) &&
                                activity == VoiceCallActivity.CALLER_SPEAKING
                            ) {
                                activity = VoiceCallActivity.QUIET
                            }
                        }
                    },
                    onChunk = { chunk ->
                        if (remoteHangupEndingRef.value == null) {
                            val b64 = Base64.encodeToString(chunk, Base64.NO_WRAP)
                            val frame = buildJsonObject {
                                put("type", "input_audio_buffer.append")
                                put("audio", b64)
                            }.toString()
                            ws.send(frame)
                        }
                    }
                )
            }
        }.onFailure {
            micUnavailable = true
            micRmsLevel = 0f
        }
    }

    val statusSubtitleText = when {
        errorLine != null -> errorLine.orEmpty()
        phase == VoiceCallPhase.CONNECTING -> tr("正在接通…", "Connecting…")
        phase == VoiceCallPhase.RECONNECTING -> tr("网络重连中…", "Reconnecting…")
        phase == VoiceCallPhase.FAILED -> tr("连接异常", "Call failed")
        phase == VoiceCallPhase.ENDING -> tr("正在挂断…", "Ending call…")
        activity == VoiceCallActivity.AGENT_THINKING -> ""
        activity == VoiceCallActivity.AGENT_SPEAKING -> ""
        activity == VoiceCallActivity.CALLER_SPEAKING -> ""
        isMuted -> tr("已静音", "Muted")
        micUnavailable -> tr("文本语音模式", "Text voice mode")
        else -> ""
    }

    val effectiveLevel = when (activity) {
        VoiceCallActivity.AGENT_SPEAKING -> speakerRmsLevel
        VoiceCallActivity.CALLER_SPEAKING -> micRmsLevel
        else -> maxOf(speakerRmsLevel, micRmsLevel)
    }

    BackHandler(enabled = isSheetVisible && !showFeedbackSheet) {
        haptics.tick()
        onMinimize()
    }

    // Island-first full-screen modal sheet with explicit 320ms slide-in / 260ms slide-out
    AnimatedVisibility(
        visible = isSheetVisible && !showFeedbackSheet,
        enter = slideInVertically(
            animationSpec = tween(durationMillis = VOICE_SHEET_ENTER_MS, easing = FastOutSlowInEasing)
        ) { it } + fadeIn(tween(VOICE_SHEET_ENTER_MS)),
        exit = slideOutVertically(
            animationSpec = tween(durationMillis = VOICE_SHEET_EXIT_MS, easing = FastOutSlowInEasing)
        ) { it } + fadeOut(tween(VOICE_SHEET_EXIT_MS)),
        modifier = modifier.fillMaxSize()
    ) {
        VoiceCallExpandedPage(
            agent = currentAgent,
            allAgents = allAgents,
            gatewayUrl = gatewayUrl,
            phase = phase,
            activity = activity,
            elapsedSec = elapsedSec,
            audioLevel = effectiveLevel,
            rmsHistory = rmsWaveformHistory,
            isMuted = isMuted,
            audioRoute = audioRoute,
            bluetoothAvailable = bluetoothAvailable,
            micPermissionDenied = micPermissionDenied,
            hasUncommittedSpeech = hasUncommittedSpeech,
            statusSubtitle = statusSubtitleText,
            liveTurns = liveTurns,
            streamingBotLine = transcriptLine,
            liveInputText = liveInputText,
            canTransfer = allAgents.any { !it.isGroup && it.id != currentAgent.id },
            onOpenTransfer = { showTransferSheet = true },
            onLiveInputChange = { liveInputText = it },
            onSendTextTurn = {
                val txt = liveInputText.trim()
                if (txt.isNotEmpty() && sendVoiceTextTurn(txt)) {
                    liveInputText = ""
                }
            },
            onManualDoneCommit = {
                haptics.tick()
                if (!commitVoiceAudioBuffer(manual = true)) {
                    Toast.makeText(context, if (isZh) "语音连接尚未就绪" else "Voice connection not ready", Toast.LENGTH_SHORT).show()
                }
            },
            onPushPrompt = {
                haptics.tick()
                val sample = if (isZh) "你好，请简要汇报当前工作进度" else "Hi, give me a brief status update"
                sendVoiceTextTurn(sample)
            },
            onReconnect = {
                haptics.tick()
                errorLine = null
                phase = VoiceCallPhase.CONNECTING
                reconnectAttempt = 0
                wsConnectionGeneration += 1
            },
            onOpenMicSettings = {
                runCatching {
                    context.startActivity(
                        Intent(
                            Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                            Uri.fromParts("package", context.packageName, null)
                        ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                    )
                }
            },
            voices = mergedVoices,
            loadingVoices = loadingVoiceOptions,
            selectedVoiceId = selectedVoiceId,
            selectedSpeed = selectedSpeed,
            selectedLanguage = selectedLanguage,
            selectedVadPacing = selectedVadPacing,
            preferenceFeedback = preferenceFeedback,
            onSelectVoice = { vid ->
                haptics.tick()
                selectedVoiceId = vid
                persistVoicePref(vid, selectedSpeed, selectedLanguage)
            },
            onSelectSpeed = { spd ->
                haptics.tick()
                selectedSpeed = spd
                persistVoicePref(selectedVoiceId, spd, selectedLanguage)
            },
            onSelectLanguage = { langCode ->
                haptics.tick()
                selectedLanguage = langCode
                persistVoicePref(selectedVoiceId, selectedSpeed, langCode)
            },
            onSelectVadPacing = { pacing ->
                haptics.tick()
                applyVadPacing(pacing)
            },
            onToggleMute = {
                haptics.switchToggle()
                applyMutedState(!isMuted)
            },
            onCycleAudioRoute = {
                haptics.switchToggle()
                val nextRoute = when (audioRoute) {
                    VoiceAudioRoute.SPEAKER -> if (bluetoothAvailable) VoiceAudioRoute.BLUETOOTH else VoiceAudioRoute.EARPIECE
                    VoiceAudioRoute.BLUETOOTH -> VoiceAudioRoute.EARPIECE
                    VoiceAudioRoute.EARPIECE -> VoiceAudioRoute.SPEAKER
                }
                applyAudioRoute(nextRoute)
            },
            onCollapse = {
                haptics.tick()
                onMinimize()
            },
            onHangup = {
                triggerHangup()
            },
            accentColor = accentColor,
            onAccentColor = onAccentColor
        )
    }

    if (showTransferSheet) {
        VoiceTransferBotSheet(
            currentAgent = currentAgent,
            candidates = allAgents.filter { !it.isGroup && it.id != currentAgent.id },
            gatewayUrl = gatewayUrl,
            transferring = transferringCall,
            onDismiss = { if (!transferringCall) showTransferSheet = false },
            onSelectTarget = { target, reason -> transferCallTo(target, reason) }
        )
    }

    // Post-Call Feedback Sheet (`VoiceCallFeedbackSheet`) with rating + comment input + submit action
    if (showFeedbackSheet) {
        ModalBottomSheet(
            onDismissRequest = {
                showFeedbackSheet = false
                latestOnDismiss()
            },
            containerColor = colors.bgHeader,
            shape = RoundedCornerShape(topStart = RokBotRadius.sheet, topEnd = RokBotRadius.sheet)
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .imePadding()
                    .padding(horizontal = 20.dp, vertical = 12.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp)
            ) {
                Text(
                    text = tr("通话已结束 · 音质如何？", "Call ended · How was the audio?"),
                    color = colors.textPrimary,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold
                )
                Text(
                    text = tr("通话时长 %02d:%02d · %d 条对话", "Duration %02d:%02d · %d turns")
                        .format(elapsedSec / 60, elapsedSec % 60, liveTurns.size),
                    color = colors.textSecondary,
                    fontSize = 12.5.sp
                )
                Row(
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                    modifier = Modifier.padding(vertical = 2.dp)
                ) {
                    val greatSelected = feedbackRating == "up"
                    val issuesSelected = feedbackRating == "down"
                    Surface(
                        onClick = {
                            haptics.tick()
                            feedbackRating = if (greatSelected) null else "up"
                        },
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = if (greatSelected) colors.success.copy(alpha = 0.16f) else colors.bgCard,
                        border = BorderStroke(
                            width = if (greatSelected) 1.5.dp else RokBotSize.border,
                            color = if (greatSelected) colors.success else colors.border
                        )
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 18.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            Icon(Icons.Rounded.ThumbUp, contentDescription = null, tint = colors.success, modifier = Modifier.size(18.dp))
                            Text(tr("清晰流畅", "Great"), color = colors.textPrimary, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                        }
                    }
                    Surface(
                        onClick = {
                            haptics.tick()
                            feedbackRating = if (issuesSelected) null else "down"
                        },
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        color = if (issuesSelected) colors.danger.copy(alpha = 0.16f) else colors.bgCard,
                        border = BorderStroke(
                            width = if (issuesSelected) 1.5.dp else RokBotSize.border,
                            color = if (issuesSelected) colors.danger else colors.border
                        )
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 18.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp)
                        ) {
                            Icon(Icons.Rounded.ThumbDown, contentDescription = null, tint = colors.danger, modifier = Modifier.size(18.dp))
                            Text(tr("有待改进", "Issues"), color = colors.textPrimary, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                        }
                    }
                }

                OutlinedTextField(
                    value = feedbackComment,
                    onValueChange = { feedbackComment = it },
                    placeholder = {
                        Text(
                            text = tr("可选：写下通话音质或延迟反馈…", "Optional: share audio or latency feedback…"),
                            fontSize = 13.sp,
                            color = colors.textMuted
                        )
                    },
                    maxLines = 3,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth()
                )

                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    verticalAlignment = Alignment.CenterVertically
                ) {
                    TextButton(
                        onClick = {
                            showFeedbackSheet = false
                            latestOnDismiss()
                        },
                        modifier = Modifier.weight(1f)
                    ) {
                        Text(tr("跳过", "Skip"), color = colors.textMuted, fontSize = 13.5.sp)
                    }
                    Button(
                        onClick = {
                            val chosenRating = feedbackRating ?: "up"
                            val commentText = feedbackComment.trim()
                            haptics.confirm()
                            feedbackSubmitted = true
                            showFeedbackSheet = false
                            scope.launch {
                                repository.api.submitVoiceCallFeedback(
                                    agentId = agent.id,
                                    callId = callId,
                                    rating = chosenRating,
                                    comment = commentText.takeIf { it.isNotEmpty() },
                                    durationMs = elapsedSec * 1000L
                                )
                            }
                            Toast.makeText(
                                context,
                                if (isZh) "感谢你的通话反馈" else "Thanks for your feedback",
                                Toast.LENGTH_SHORT
                            ).show()
                            latestOnDismiss()
                        },
                        enabled = feedbackRating != null || feedbackComment.isNotBlank(),
                        shape = RoundedCornerShape(RokBotRadius.pill),
                        colors = ButtonDefaults.buttonColors(containerColor = accentColor, contentColor = onAccentColor),
                        modifier = Modifier.weight(1.6f)
                    ) {
                Text(tr("提交反馈", "Submit feedback"), fontSize = 14.sp, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        }
    }

    if (!isSheetVisible && !showFeedbackSheet && showFloatingMinimizedPill) {
        Box(modifier = Modifier.fillMaxSize()) {
            MinimizedCallTopBarButton(
                elapsedSec = elapsedSec,
                phase = phase,
                isMuted = isMuted,
                agent = currentAgent,
                onClick = {
                    haptics.tick()
                    onExpand()
                },
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .statusBarsPadding()
                    .padding(top = 8.dp, end = 14.dp)
            )
        }
    }
}

/**
 * Single-Canvas RMS waveform driven strictly by real PCM RMS samples when speaking or listening.
 * Never fakes `sin()` oscillation during speech.
 */
@Composable
private fun VoiceRmsWaveformCanvas(
    phase: VoiceCallPhase,
    activity: VoiceCallActivity,
    level: Float,
    history: List<Float>,
    isMuted: Boolean,
    accentColor: Color,
    barCount: Int = 14,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val barColor = when {
        phase == VoiceCallPhase.FAILED -> colors.danger
        phase == VoiceCallPhase.RECONNECTING -> Color(0xFFF59E0B)
        isMuted && activity != VoiceCallActivity.AGENT_SPEAKING -> colors.textMuted.copy(alpha = 0.45f)
        activity == VoiceCallActivity.AGENT_SPEAKING -> accentColor
        activity == VoiceCallActivity.CALLER_SPEAKING -> colors.success
        activity == VoiceCallActivity.AGENT_THINKING -> accentColor.copy(alpha = 0.78f)
        phase == VoiceCallPhase.LIVE -> accentColor.copy(alpha = 0.55f)
        else -> colors.textMuted.copy(alpha = 0.5f)
    }

    val idlePulseTransition = rememberInfiniteTransition(label = "idle_wave_pulse")
    val idlePulse by idlePulseTransition.animateFloat(
        initialValue = 0.18f,
        targetValue = 0.42f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 1200, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Reverse
        ),
        label = "idle_pulse"
    )

    val isRealSpeech = activity == VoiceCallActivity.AGENT_SPEAKING ||
        (activity == VoiceCallActivity.CALLER_SPEAKING && !isMuted)

    Canvas(
        modifier = modifier
            .width(((barCount.coerceAtLeast(1) * 7) - 4).coerceAtLeast(28).dp)
            .height(28.dp)
    ) {
        val count = barCount.coerceAtLeast(1)
        val barW = 3.dp.toPx()
        val gapW = 4.dp.toPx()
        val stride = barW + gapW
        val minH = 3.dp.toPx()
        val maxH = size.height
        val last = (count - 1).coerceAtLeast(1).toFloat()
        val rightFalloff = 0.7f
        val restLevel = 0.18f
        val swing = 0.72f

        for (i in 0 until count) {
            val distanceFromLeft = i.toFloat() / last
            val leftBoost = 1f - distanceFromLeft * rightFalloff
            val rawAmplitude = when {
                phase == VoiceCallPhase.FAILED || (isMuted && activity != VoiceCallActivity.AGENT_SPEAKING) -> 0f
                isRealSpeech -> {
                    val histIdx = history.size - count + i
                    val histVal = if (histIdx in history.indices) history[histIdx] else 0f
                    val sample = maxOf(histVal, if (i == count - 1) level else 0f).coerceIn(0f, 1f)
                    (restLevel + sample * swing * leftBoost).coerceIn(0f, 1f)
                }
                activity == VoiceCallActivity.AGENT_THINKING -> {
                    val wave = idlePulse * (0.65f + 0.35f * ((i % 3) / 2f)) * leftBoost
                    (restLevel + wave * swing).coerceIn(0f, 1f)
                }
                phase == VoiceCallPhase.CONNECTING || phase == VoiceCallPhase.RECONNECTING -> {
                    (restLevel + idlePulse * 0.45f * leftBoost).coerceIn(0f, 1f)
                }
                else -> restLevel
            }
            val barH = if (phase == VoiceCallPhase.FAILED || (isMuted && activity != VoiceCallActivity.AGENT_SPEAKING)) {
                minH
            } else {
                (rawAmplitude * maxH).coerceIn(minH, maxH)
            }
            val left = i * stride
            val top = (size.height - barH) * 0.5f
            drawRoundRect(
                color = barColor,
                topLeft = Offset(left, top),
                size = Size(barW, barH),
                cornerRadius = CornerRadius(barW * 0.5f, barW * 0.5f)
            )
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun VoiceSettingsPanel(
    voices: List<VoiceOption>,
    loadingVoices: Boolean,
    selectedVoiceId: String?,
    selectedSpeed: Float,
    selectedLanguage: String,
    selectedVadPacing: VoiceVadPacing,
    audioRoute: VoiceAudioRoute,
    bluetoothAvailable: Boolean,
    preferenceFeedback: String?,
    accentColor: Color,
    onSelectVoice: (String?) -> Unit,
    onSelectSpeed: (Float) -> Unit,
    onSelectLanguage: (String) -> Unit,
    onSelectVadPacing: (VoiceVadPacing) -> Unit,
    onCycleAudioRoute: () -> Unit,
    modifier: Modifier = Modifier
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val routeIcon = when (audioRoute) {
        VoiceAudioRoute.BLUETOOTH -> Icons.Rounded.BluetoothAudio
        VoiceAudioRoute.SPEAKER -> Icons.Rounded.VolumeUp
        VoiceAudioRoute.EARPIECE -> Icons.Rounded.Hearing
    }
    val routeLabel = when (audioRoute) {
        VoiceAudioRoute.BLUETOOTH -> tr("蓝牙", "Bluetooth")
        VoiceAudioRoute.SPEAKER -> tr("扬声器", "Speaker")
        VoiceAudioRoute.EARPIECE -> tr("听筒", "Earpiece")
    }
    Column(
        modifier = modifier,
        verticalArrangement = Arrangement.spacedBy(9.dp)
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween
        ) {
            Text(
                text = tr("通话设置", "Call settings"),
                color = colors.textPrimary,
                fontSize = 13.5.sp,
                fontWeight = FontWeight.SemiBold
            )
            Surface(
                onClick = onCycleAudioRoute,
                shape = RoundedCornerShape(RokBotRadius.pill),
                color = colors.bgSurface2,
                border = BorderStroke(RokBotSize.border, colors.border)
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 9.dp, vertical = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    Icon(
                        imageVector = routeIcon,
                        contentDescription = null,
                        tint = if (audioRoute == VoiceAudioRoute.BLUETOOTH && bluetoothAvailable) accentColor else colors.textPrimary,
                        modifier = Modifier.size(13.dp)
                    )
                    Text(
                        text = routeLabel,
                        color = colors.textPrimary,
                        fontSize = 11.sp,
                        fontWeight = FontWeight.Medium
                    )
                }
            }
        }

        Text(
            text = tr("语言", "Language"),
            color = colors.textSecondary,
            fontSize = 11.5.sp
        )
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            VOICE_LANGUAGES.forEach { lang ->
                VoicePillChip(
                    label = if (isZh) lang.zhLabel else lang.enLabel,
                    selected = selectedLanguage == lang.code,
                    accentColor = accentColor,
                    onClick = { onSelectLanguage(lang.code) }
                )
            }
        }

        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp)
        ) {
            Text(
                text = tr("音色", "Voice"),
                color = colors.textSecondary,
                fontSize = 11.5.sp
            )
            if (loadingVoices) {
                CircularProgressIndicator(modifier = Modifier.size(11.dp), strokeWidth = 1.5.dp, color = accentColor)
            }
        }
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            VoicePillChip(
                label = tr("自动（按 Bot 匹配）", "Auto (match Bot)"),
                selected = selectedVoiceId == null,
                accentColor = accentColor,
                onClick = { onSelectVoice(null) }
            )
            voices.forEach { v ->
                VoicePillChip(
                    label = v.name.ifBlank { v.id },
                    selected = selectedVoiceId == v.id,
                    accentColor = accentColor,
                    onClick = { onSelectVoice(v.id) }
                )
            }
        }

        Text(
            text = tr("语速", "Speed"),
            color = colors.textSecondary,
            fontSize = 11.5.sp
        )
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            VOICE_SPEED_PRESETS.forEach { preset ->
                val isSelected = abs(selectedSpeed - preset) < 0.04f
                VoicePillChip(
                    label = formatSpeedLabel(preset),
                    selected = isSelected,
                    accentColor = accentColor,
                    onClick = { onSelectSpeed(preset) }
                )
            }
        }

        Text(
            text = tr("断句节奏", "Turn pacing"),
            color = colors.textSecondary,
            fontSize = 11.5.sp
        )
        FlowRow(
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
            modifier = Modifier.fillMaxWidth()
        ) {
            VoiceVadPacing.values().forEach { pacing ->
                VoicePillChip(
                    label = if (isZh) pacing.zhLabel else pacing.enLabel,
                    selected = selectedVadPacing == pacing,
                    accentColor = accentColor,
                    onClick = { onSelectVadPacing(pacing) }
                )
            }
        }

        Text(
            text = preferenceFeedback ?: tr(
                "设置按 Bot 保存，通话中更改从下一句回复开始生效。",
                "Saved per Bot. Changes apply starting from the next reply."
            ),
            color = if (preferenceFeedback != null) accentColor else colors.textMuted,
            fontSize = 11.sp
        )
    }
}

@Composable
private fun VoiceTranscriptListBox(
    turns: List<LiveVoiceTurn>,
    streamingBotLine: String,
    agentName: String,
    maxHeightDp: Int,
    isMuted: Boolean,
    isZh: Boolean
) {
    val colors = RokBotPalette
    val listState = rememberLazyListState()
    LaunchedEffect(turns.size, streamingBotLine) {
        if (turns.isNotEmpty() || streamingBotLine.isNotBlank()) {
            runCatching { listState.animateScrollToItem(0) }
        }
    }

    if (turns.isEmpty() && streamingBotLine.isBlank()) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .padding(vertical = 18.dp),
            contentAlignment = Alignment.Center
        ) {
            Text(
                text = resolveVoiceEmptyTranscriptHint(isMuted = isMuted, isZh = isZh),
                color = colors.textMuted,
                fontSize = 13.5.sp
            )
        }
    } else {
        // Inverted live transcript feed: newest turns sit at bottom and grow upward.
        val reversedTurns = turns.asReversed().toList()
        LazyColumn(
            state = listState,
            reverseLayout = true,
            contentPadding = PaddingValues(vertical = 14.dp),
            modifier = Modifier
                .fillMaxSize()
                .heightIn(max = maxHeightDp.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp)
        ) {
            if (streamingBotLine.isNotBlank()) {
                item(key = "streaming_bot") {
                    Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.Start) {
                        Surface(
                            shape = RoundedCornerShape(18.dp),
                            color = colors.assistantBubble,
                            modifier = Modifier.widthIn(max = 280.dp)
                        ) {
                            Text(
                                text = "$agentName: $streamingBotLine",
                                color = colors.textPrimary,
                                fontSize = 14.sp,
                                lineHeight = 19.sp,
                                modifier = Modifier.padding(horizontal = 13.dp, vertical = 8.dp)
                            )
                        }
                    }
                }
            }
            items(reversedTurns, key = { it.id }) { t ->
                val isUser = t.role == "user"
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = if (isUser) Arrangement.End else Arrangement.Start
                ) {
                    Surface(
                        shape = RoundedCornerShape(18.dp),
                        color = if (isUser) colors.userBubble else colors.assistantBubble,
                        modifier = Modifier.widthIn(max = 280.dp)
                    ) {
                        Text(
                            text = (if (isUser) (if (isZh) "你：" else "You: ") else "$agentName: ") + t.text,
                            color = if (isUser) colors.userBubbleText else colors.textPrimary,
                            fontSize = 14.sp,
                            lineHeight = 19.sp,
                            modifier = Modifier.padding(horizontal = 13.dp, vertical = 8.dp)
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun VoiceTurnInputBar(
    value: String,
    onValueChange: (String) -> Unit,
    enabled: Boolean,
    isMuted: Boolean,
    hasUncommittedSpeech: Boolean,
    accentColor: Color,
    onAccentColor: Color,
    onSend: () -> Unit,
    onManualDoneCommit: () -> Unit,
    onPushPrompt: () -> Unit
) {
    val colors = RokBotPalette
    val haptics = rememberRokBotHaptics()
    Row(
        modifier = Modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp)
    ) {
        Surface(
            shape = CircleShape,
            color = colors.glassSurface,
            border = BorderStroke(1.dp, colors.glassStroke),
            shadowElevation = 0.dp,
            tonalElevation = 0.dp,
            modifier = Modifier
                .weight(1f)
                .height(42.dp)
                .rokBotSoftShadow(shapeRadiusDp = 21.dp)
        ) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .padding(horizontal = 15.dp),
                contentAlignment = Alignment.CenterStart
            ) {
                if (value.isEmpty()) {
                    Text(
                        text = tr("输入语音内容并发送…", "Type to speak in call…"),
                        color = colors.textMuted,
                        fontSize = 13.5.sp,
                        maxLines = 1
                    )
                }
                BasicTextField(
                    value = value,
                    onValueChange = onValueChange,
                    singleLine = true,
                    textStyle = TextStyle(color = colors.textPrimary, fontSize = 14.sp),
                    cursorBrush = SolidColor(colors.textPrimary),
                    modifier = Modifier.fillMaxWidth()
                )
            }
        }

        if (value.isBlank() && enabled && !isMuted) {
            Surface(
                onClick = {
                    haptics.tick()
                    onManualDoneCommit()
                },
                shape = CircleShape,
                color = if (hasUncommittedSpeech) colors.success else colors.glassSurface,
                border = BorderStroke(1.dp, if (hasUncommittedSpeech) colors.success else colors.glassStroke),
                shadowElevation = 0.dp,
                tonalElevation = 0.dp,
                modifier = Modifier
                    .height(42.dp)
                    .rokBotSoftShadow(shapeRadiusDp = 21.dp)
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp)
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Done,
                        contentDescription = null,
                        tint = if (hasUncommittedSpeech) Color.White else colors.textPrimary,
                        modifier = Modifier.size(16.dp)
                    )
                    Text(
                        text = tr("说完", "Done"),
                        color = if (hasUncommittedSpeech) Color.White else colors.textPrimary,
                        fontSize = 12.5.sp,
                        fontWeight = FontWeight.SemiBold
                    )
                }
            }
        }

        Surface(
            onClick = {
                haptics.tick()
                if (value.isNotBlank()) onSend() else onPushPrompt()
            },
            enabled = enabled,
            shape = CircleShape,
            color = if (enabled) colors.textPrimary else colors.bgSurface2,
            border = if (enabled) null else BorderStroke(1.dp, colors.border),
            shadowElevation = 0.dp,
            tonalElevation = 0.dp,
            modifier = Modifier
                .height(42.dp)
                .then(if (enabled) Modifier.rokBotSoftShadow(shapeRadiusDp = 21.dp) else Modifier)
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 13.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp)
            ) {
                Icon(
                    imageVector = if (value.isNotBlank()) Icons.AutoMirrored.Rounded.Send else Icons.Rounded.RecordVoiceOver,
                    contentDescription = null,
                    tint = if (enabled) colors.bgPaper else colors.textMuted,
                    modifier = Modifier.size(16.dp)
                )
                Text(
                    text = if (value.isNotBlank()) tr("发送", "Send") else tr("发言", "Speak"),
                    color = if (enabled) colors.bgPaper else colors.textMuted,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.SemiBold
                )
            }
        }
    }
}

@Composable
private fun VoiceCallExpandedPage(
    agent: AgentSummary,
    allAgents: List<AgentSummary>,
    gatewayUrl: String?,
    phase: VoiceCallPhase,
    activity: VoiceCallActivity,
    elapsedSec: Int,
    audioLevel: Float,
    rmsHistory: List<Float>,
    isMuted: Boolean,
    audioRoute: VoiceAudioRoute,
    bluetoothAvailable: Boolean,
    micPermissionDenied: Boolean,
    hasUncommittedSpeech: Boolean,
    statusSubtitle: String,
    liveTurns: List<LiveVoiceTurn>,
    streamingBotLine: String,
    liveInputText: String,
    canTransfer: Boolean,
    onOpenTransfer: () -> Unit,
    onLiveInputChange: (String) -> Unit,
    onSendTextTurn: () -> Unit,
    onManualDoneCommit: () -> Unit,
    onPushPrompt: () -> Unit,
    onReconnect: () -> Unit,
    onOpenMicSettings: () -> Unit,
    voices: List<VoiceOption>,
    loadingVoices: Boolean,
    selectedVoiceId: String?,
    selectedSpeed: Float,
    selectedLanguage: String,
    selectedVadPacing: VoiceVadPacing,
    preferenceFeedback: String?,
    onSelectVoice: (String?) -> Unit,
    onSelectSpeed: (Float) -> Unit,
    onSelectLanguage: (String) -> Unit,
    onSelectVadPacing: (VoiceVadPacing) -> Unit,
    onToggleMute: () -> Unit,
    onCycleAudioRoute: () -> Unit,
    onCollapse: () -> Unit,
    onHangup: () -> Unit,
    accentColor: Color,
    onAccentColor: Color
) {
    val colors = RokBotPalette
    val isZh = LocalIsChinese.current
    val haptics = rememberRokBotHaptics()
    var showInlineSettings by remember { mutableStateOf(false) }
    var showKeyboardInput by remember { mutableStateOf(false) }
    var sheetDragDp by remember { mutableFloatStateOf(0f) }

    val stateChipColor = when {
        phase == VoiceCallPhase.FAILED -> Color(0xFFEF4444)
        phase == VoiceCallPhase.RECONNECTING -> Color(0xFFF59E0B)
        phase == VoiceCallPhase.CONNECTING -> Color(0xFF60A5FA)
        activity == VoiceCallActivity.AGENT_SPEAKING -> accentColor
        activity == VoiceCallActivity.CALLER_SPEAKING -> Color(0xFF34D399)
        else -> Color(0xFF22C55E)
    }
    val stateChipLabel = when {
        phase == VoiceCallPhase.CONNECTING -> tr("连接中", "Connecting")
        phase == VoiceCallPhase.RECONNECTING -> tr("重连中", "Reconnecting")
        phase == VoiceCallPhase.FAILED -> tr("已断开", "Disconnected")
        phase == VoiceCallPhase.ENDING -> tr("结束中", "Ending")
        activity == VoiceCallActivity.AGENT_SPEAKING -> tr("回复中", "Speaking")
        activity == VoiceCallActivity.AGENT_THINKING -> tr("思考中", "Thinking")
        activity == VoiceCallActivity.CALLER_SPEAKING -> tr("聆听中", "Listening")
        isMuted -> tr("已静音", "Muted")
        else -> tr("通话中", "On Call")
    }

    val acousticTransition = rememberInfiniteTransition(label = "phone_call_rings")
    val ringPulse by acousticTransition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(
                durationMillis = when (activity) {
                    VoiceCallActivity.AGENT_SPEAKING -> 1400
                    VoiceCallActivity.CALLER_SPEAKING -> 1200
                    VoiceCallActivity.AGENT_THINKING -> 1800
                    VoiceCallActivity.QUIET -> 2800
                },
                easing = LinearEasing
            ),
            repeatMode = RepeatMode.Restart
        ),
        label = "ring_pulse"
    )
    val orbBreath by acousticTransition.animateFloat(
        initialValue = 0.985f,
        targetValue = 1.035f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 2200, easing = FastOutSlowInEasing),
            repeatMode = RepeatMode.Reverse
        ),
        label = "orb_breath"
    )
    val reactiveScale by animateFloatAsState(
        targetValue = orbBreath + (audioLevel * 0.12f) + (if (activity == VoiceCallActivity.AGENT_SPEAKING) 0.04f else 0f),
        animationSpec = RokBotMotion.dampedFloatSpring,
        label = "orb_reactive_scale"
    )

    val avatarLivingState = remember(phase, activity) {
        resolveVoiceCallLivingState(phase, activity)
    }
    val hasConversationContent = showInlineSettings || liveTurns.isNotEmpty() || streamingBotLine.isNotBlank()
    val heroAvatarSize by animateDpAsState(
        targetValue = if (hasConversationContent) 72.dp else 96.dp,
        animationSpec = tween(durationMillis = 320, easing = FastOutSlowInEasing),
        label = "voice_hero_avatar_size"
    )
    val heroFieldSize by animateDpAsState(
        targetValue = if (hasConversationContent) 128.dp else 164.dp,
        animationSpec = tween(durationMillis = 320, easing = FastOutSlowInEasing),
        label = "voice_hero_field_size"
    )

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.bgPaper)
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null
            ) {}
    ) {
        // Restrained Sand ambient glow behind the centered Bot Orb
        Canvas(modifier = Modifier.fillMaxSize()) {
            val baseAlpha = if (colors.isDark) 0.14f else 0.07f
            val speakingAlpha = if (colors.isDark) 0.21f else 0.11f
            drawCircle(
                brush = Brush.radialGradient(
                    colors = listOf(
                        accentColor.copy(alpha = if (activity == VoiceCallActivity.AGENT_SPEAKING) speakingAlpha else baseAlpha),
                        Color.Transparent
                    ),
                    center = Offset(size.width * 0.5f, size.height * 0.26f),
                    radius = size.minDimension * 0.52f
                ),
                center = Offset(size.width * 0.5f, size.height * 0.26f),
                radius = size.minDimension * 0.52f
            )
        }

        Column(
            modifier = Modifier
                .fillMaxSize()
                .statusBarsPadding()
                .navigationBarsPadding()
                .imePadding()
        ) {
            // Top Bar (matching HomeTopBar & ChatTopBar frosted glass pill chrome)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(58.dp)
                    .pointerInput(Unit) {
                        detectVerticalDragGestures(
                            onDragEnd = {
                                if (sheetDragDp > 48f) {
                                    onCollapse()
                                }
                                sheetDragDp = 0f
                            },
                            onDragCancel = { sheetDragDp = 0f },
                            onVerticalDrag = { _, dragAmount ->
                                if (dragAmount > 0f) sheetDragDp += dragAmount / density
                            }
                        )
                    }
                    .padding(horizontal = 12.dp),
                verticalAlignment = Alignment.CenterVertically
            ) {
                val minInteraction = remember { MutableInteractionSource() }
                Surface(
                    onClick = {
                        haptics.tick()
                        onCollapse()
                    },
                    interactionSource = minInteraction,
                    shape = CircleShape,
                    color = colors.glassSurface,
                    border = BorderStroke(1.dp, colors.glassStroke),
                    shadowElevation = 0.dp,
                    tonalElevation = 0.dp,
                    modifier = Modifier
                        .size(RokBotSize.circleButton)
                        .rokBotPressScale(pressedScale = 0.95f, interactionSource = minInteraction)
                        .rokBotSoftShadow(isCircle = true)
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            imageVector = Icons.Rounded.KeyboardArrowDown,
                            contentDescription = tr("最小化为顶栏通话按钮", "Minimize call"),
                            tint = colors.textPrimary,
                            modifier = Modifier.size(22.dp)
                        )
                    }
                }

                Spacer(Modifier.weight(1f))

                Surface(
                    shape = CircleShape,
                    color = colors.glassSurface,
                    border = BorderStroke(1.dp, colors.glassStroke),
                    shadowElevation = 0.dp,
                    tonalElevation = 0.dp,
                    modifier = Modifier
                        .height(RokBotSize.circleButton)
                        .rokBotSoftShadow(shapeRadiusDp = 20.dp)
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(7.dp)
                    ) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(CircleShape)
                                .background(stateChipColor)
                        )
                        Text(
                            text = "%02d:%02d".format(elapsedSec / 60, elapsedSec % 60),
                            color = colors.textPrimary,
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            style = TextStyle(fontFeatureSettings = "tnum")
                        )
                        if (phase != VoiceCallPhase.LIVE || isMuted) {
                            Text(
                                text = "· $stateChipLabel",
                                color = colors.textSecondary,
                                fontSize = 12.5.sp,
                                fontWeight = FontWeight.Medium
                            )
                        }
                    }
                }

                Spacer(Modifier.weight(1f))

                if (canTransfer) {
                    val transferInteraction = remember { MutableInteractionSource() }
                    Surface(
                        onClick = {
                            haptics.tick()
                            onOpenTransfer()
                        },
                        interactionSource = transferInteraction,
                        shape = CircleShape,
                        color = colors.glassSurface,
                        border = BorderStroke(1.dp, colors.glassStroke),
                        shadowElevation = 0.dp,
                        tonalElevation = 0.dp,
                        modifier = Modifier
                            .size(RokBotSize.circleButton)
                            .rokBotPressScale(pressedScale = 0.95f, interactionSource = transferInteraction)
                            .rokBotSoftShadow(isCircle = true)
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(
                                imageVector = Icons.Rounded.SwapHoriz,
                                contentDescription = tr("转接通话", "Transfer call"),
                                tint = colors.textPrimary,
                                modifier = Modifier.size(19.dp)
                            )
                        }
                    }
                    Spacer(Modifier.width(6.dp))
                }

                val settingsInteraction = remember { MutableInteractionSource() }
                Surface(
                    onClick = {
                        haptics.tick()
                        showInlineSettings = !showInlineSettings
                    },
                    interactionSource = settingsInteraction,
                    shape = CircleShape,
                    color = if (showInlineSettings) colors.textPrimary else colors.glassSurface,
                    border = BorderStroke(1.dp, if (showInlineSettings) colors.textPrimary else colors.glassStroke),
                    shadowElevation = 0.dp,
                    tonalElevation = 0.dp,
                    modifier = Modifier
                        .size(RokBotSize.circleButton)
                        .rokBotPressScale(pressedScale = 0.95f, interactionSource = settingsInteraction)
                        .rokBotSoftShadow(isCircle = true)
                ) {
                    Box(contentAlignment = Alignment.Center) {
                        Icon(
                            imageVector = Icons.Rounded.Settings,
                            contentDescription = tr("音色与语速设置", "Voice and speed settings"),
                            tint = if (showInlineSettings) colors.bgPaper else colors.textPrimary,
                            modifier = Modifier.size(19.dp)
                        )
                    }
                }
            }

            // Mic permission denied banner
            AnimatedVisibility(visible = micPermissionDenied) {
                Surface(
                    shape = SquircleShape(RokBotRadius.card),
                    color = colors.danger.copy(alpha = 0.10f),
                    border = BorderStroke(RokBotSize.border, colors.danger.copy(alpha = 0.35f)),
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 4.dp)
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
                        verticalAlignment = Alignment.CenterVertically
                    ) {
                        Icon(Icons.Rounded.MicOff, contentDescription = null, tint = colors.danger, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(8.dp))
                        Text(
                            text = tr("未授予麦克风权限，可点击设置授权", "Mic permission denied"),
                            color = colors.textPrimary,
                            fontSize = 12.sp,
                            modifier = Modifier.weight(1f)
                        )
                        TextButton(
                            onClick = onOpenMicSettings,
                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                            modifier = Modifier.height(26.dp)
                        ) {
                            Text(tr("去设置", "Settings"), color = colors.danger, fontSize = 12.sp, fontWeight = FontWeight.SemiBold)
                        }
                    }
                }
            }

            // Sand-styled Voice & Speed selector drawer
            AnimatedVisibility(visible = showInlineSettings) {
                Surface(
                    shape = SquircleShape(RokBotRadius.card),
                    color = colors.bgCard,
                    border = BorderStroke(RokBotSize.border, colors.border),
                    shadowElevation = 0.dp,
                    tonalElevation = 0.dp,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 4.dp)
                        .rokBotSoftShadow(shapeRadiusDp = 20.dp)
                ) {
                    VoiceSettingsPanel(
                        voices = voices,
                        loadingVoices = loadingVoices,
                        selectedVoiceId = selectedVoiceId,
                        selectedSpeed = selectedSpeed,
                        selectedLanguage = selectedLanguage,
                        selectedVadPacing = selectedVadPacing,
                        audioRoute = audioRoute,
                        bluetoothAvailable = bluetoothAvailable,
                        preferenceFeedback = preferenceFeedback,
                        accentColor = accentColor,
                        onSelectVoice = onSelectVoice,
                        onSelectSpeed = onSelectSpeed,
                        onSelectLanguage = onSelectLanguage,
                        onSelectVadPacing = onSelectVadPacing,
                        onCycleAudioRoute = onCycleAudioRoute,
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 260.dp)
                            .verticalScroll(rememberScrollState())
                            .padding(14.dp)
                    )
                }
            }

            // Centered Bot Hero Header (adapts smoothly from 96.dp down to 72.dp once turns appear)
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(top = 6.dp, bottom = 4.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(7.dp)
            ) {
                Box(
                    modifier = Modifier.size(heroFieldSize),
                    contentAlignment = Alignment.Center
                ) {
                    val ringColor = when {
                        phase == VoiceCallPhase.FAILED -> colors.danger
                        activity == VoiceCallActivity.CALLER_SPEAKING -> colors.success
                        else -> accentColor
                    }
                    val energyBoost = when {
                        phase == VoiceCallPhase.FAILED -> 0.0f
                        activity == VoiceCallActivity.AGENT_SPEAKING -> maxOf(audioLevel, 0.26f)
                        activity == VoiceCallActivity.CALLER_SPEAKING -> maxOf(audioLevel, 0.32f)
                        activity == VoiceCallActivity.AGENT_THINKING -> 0.40f
                        else -> 0.16f
                    }
                    Canvas(modifier = Modifier.fillMaxSize()) {
                        val baseRadius = (heroAvatarSize * 0.5f).toPx()
                        val maxRadius = size.minDimension * 0.49f
                        for (ringIdx in 0 until 3) {
                            val t = (ringPulse + ringIdx / 3f) % 1f
                            val radius = baseRadius + (maxRadius - baseRadius) * t * (0.55f + 0.45f * energyBoost)
                            val alpha = (1f - t) * (0.28f * energyBoost + 0.05f)
                            drawCircle(
                                color = ringColor.copy(alpha = alpha.coerceIn(0.02f, 0.30f)),
                                radius = radius,
                                style = Stroke(width = (1.6f - ringIdx * 0.25f).dp.toPx())
                            )
                        }
                    }
                    Box(
                        modifier = Modifier
                            .size(heroAvatarSize)
                            .scale(reactiveScale),
                        contentAlignment = Alignment.Center
                    ) {
                        AgentAvatar(
                            agent = agent,
                            allAgents = allAgents,
                            gatewayUrl = gatewayUrl,
                            size = heroAvatarSize,
                            showRunningDot = phase == VoiceCallPhase.LIVE,
                            livingState = avatarLivingState
                        )
                    }
                }

                Text(
                    text = agent.name.ifBlank { agent.id },
                    color = colors.textPrimary,
                    fontSize = 20.sp,
                    fontWeight = FontWeight.Bold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis
                )

                VoiceRmsWaveformCanvas(
                    phase = phase,
                    activity = activity,
                    level = audioLevel,
                    history = rmsHistory,
                    isMuted = isMuted,
                    accentColor = accentColor,
                    barCount = 18
                )

                // Do not show "正在识别与思考…" text while running; state is expressed via the top Bot animated living shape.
                if (statusSubtitle.isNotBlank()) {
                    Text(
                        text = statusSubtitle,
                        color = if (phase == VoiceCallPhase.FAILED) colors.danger else colors.textSecondary,
                        fontSize = 12.5.sp
                    )
                }

                if (phase == VoiceCallPhase.FAILED) {
                    Surface(
                        onClick = {
                            haptics.tick()
                            onReconnect()
                        },
                        shape = CircleShape,
                        color = colors.textPrimary
                    ) {
                        Text(
                            text = tr("重新连接", "Reconnect"),
                            color = colors.bgPaper,
                            fontSize = 12.5.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 7.dp)
                        )
                    }
                }
            }

            // Borderless Paper Live Transcript directly on colors.bgPaper with subtle top/bottom edge fades
            Box(
                contentAlignment = Alignment.BottomCenter,
                modifier = Modifier
                    .weight(1f)
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp)
            ) {
                VoiceTranscriptListBox(
                    turns = liveTurns,
                    streamingBotLine = streamingBotLine,
                    agentName = agent.name.ifBlank { "Bot" },
                    maxHeightDp = 640,
                    isMuted = isMuted,
                    isZh = isZh
                )
                Box(
                    modifier = Modifier
                        .align(Alignment.TopCenter)
                        .fillMaxWidth()
                        .height(16.dp)
                        .background(Brush.verticalGradient(colors = listOf(colors.bgPaper, Color.Transparent)))
                )
                Box(
                    modifier = Modifier
                        .align(Alignment.BottomCenter)
                        .fillMaxWidth()
                        .height(16.dp)
                        .background(Brush.verticalGradient(colors = listOf(Color.Transparent, colors.bgPaper)))
                )
            }

            // Optional floating "Done" pill while voice turn is buffering and keyboard bar is closed
            AnimatedVisibility(
                visible = shouldShowVoiceDonePill(
                    phase = phase,
                    showKeyboardInput = showKeyboardInput,
                    isMuted = isMuted,
                    selectedVadPacing = selectedVadPacing,
                    hasUncommittedSpeech = hasUncommittedSpeech
                ),
                modifier = Modifier.align(Alignment.CenterHorizontally)
            ) {
                Surface(
                    onClick = {
                        haptics.tick()
                        onManualDoneCommit()
                    },
                    shape = CircleShape,
                    color = colors.success,
                    shadowElevation = 0.dp,
                    tonalElevation = 0.dp,
                    modifier = Modifier
                        .padding(bottom = 6.dp)
                        .rokBotSoftShadow(shapeRadiusDp = 18.dp)
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 14.dp, vertical = 7.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp)
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Done,
                            contentDescription = null,
                            tint = Color.White,
                            modifier = Modifier.size(15.dp)
                        )
                        Text(
                            text = tr("说完", "Done"),
                            color = Color.White,
                            fontSize = 12.5.sp,
                            fontWeight = FontWeight.SemiBold
                        )
                    }
                }
            }

            // Collapsible Composer-style Keyboard Bar (hidden by default so call screen stays uncluttered)
            AnimatedVisibility(visible = showKeyboardInput) {
                Box(modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp)) {
                    VoiceTurnInputBar(
                        value = liveInputText,
                        onValueChange = onLiveInputChange,
                        enabled = phase == VoiceCallPhase.LIVE,
                        isMuted = isMuted,
                        hasUncommittedSpeech = hasUncommittedSpeech,
                        accentColor = accentColor,
                        onAccentColor = onAccentColor,
                        onSend = onSendTextTurn,
                        onManualDoneCommit = onManualDoneCommit,
                        onPushPrompt = onPushPrompt
                    )
                }
            }

            val routeIcon = when (audioRoute) {
                VoiceAudioRoute.BLUETOOTH -> Icons.Rounded.BluetoothAudio
                VoiceAudioRoute.SPEAKER -> Icons.Rounded.VolumeUp
                VoiceAudioRoute.EARPIECE -> Icons.Rounded.Hearing
            }
            val routeLabel = when (audioRoute) {
                VoiceAudioRoute.BLUETOOTH -> tr("蓝牙", "Bluetooth")
                VoiceAudioRoute.SPEAKER -> tr("扬声器", "Speaker")
                VoiceAudioRoute.EARPIECE -> tr("听筒", "Earpiece")
            }

            // Unified Frosted Glass 4-Button Dock: [Mute] [Audio Route] [Type] [Hang Up]
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 24.dp, vertical = 14.dp),
                horizontalArrangement = Arrangement.SpaceEvenly,
                verticalAlignment = Alignment.CenterVertically
            ) {
                ToolbarCircleAction(
                    icon = if (isMuted) Icons.Rounded.MicOff else Icons.Rounded.Mic,
                    label = if (isMuted) tr("取消静音", "Unmute") else tr("静音", "Mute"),
                    active = isMuted,
                    activeBg = colors.danger.copy(alpha = 0.14f),
                    activeBorder = colors.danger.copy(alpha = 0.45f),
                    activeTint = colors.danger,
                    onClick = {
                        haptics.switchToggle()
                        onToggleMute()
                    }
                )
                ToolbarCircleAction(
                    icon = routeIcon,
                    label = routeLabel,
                    active = audioRoute != VoiceAudioRoute.EARPIECE,
                    activeBg = colors.textPrimary,
                    activeBorder = colors.textPrimary,
                    activeTint = colors.bgPaper,
                    onClick = {
                        haptics.tick()
                        onCycleAudioRoute()
                    }
                )
                ToolbarCircleAction(
                    icon = Icons.Rounded.Keyboard,
                    label = tr("输入", "Type"),
                    active = showKeyboardInput,
                    activeBg = colors.textPrimary,
                    activeBorder = colors.textPrimary,
                    activeTint = colors.bgPaper,
                    onClick = {
                        haptics.tick()
                        showKeyboardInput = !showKeyboardInput
                    }
                )
                Column(
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(5.dp)
                ) {
                    val hangupInteraction = remember { MutableInteractionSource() }
                    Surface(
                        onClick = {
                            haptics.confirm()
                            onHangup()
                        },
                        interactionSource = hangupInteraction,
                        shape = CircleShape,
                        color = Color(0xFFEF4444),
                        shadowElevation = 0.dp,
                        tonalElevation = 0.dp,
                        modifier = Modifier
                            .size(54.dp)
                            .rokBotPressScale(pressedScale = 0.94f, interactionSource = hangupInteraction)
                            .rokBotSoftShadow(isCircle = true)
                    ) {
                        Box(contentAlignment = Alignment.Center) {
                            Icon(
                                imageVector = Icons.Rounded.CallEnd,
                                contentDescription = tr("挂断", "Hang up"),
                                tint = Color.White,
                                modifier = Modifier.size(25.dp)
                            )
                        }
                    }
                    Text(tr("挂断", "End"), color = colors.textSecondary, fontSize = 11.5.sp)
                }
            }
        }
    }
}

@Composable
private fun ToolbarCircleAction(
    icon: ImageVector,
    label: String,
    active: Boolean,
    activeBg: Color,
    activeBorder: Color,
    activeTint: Color,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    val interaction = remember { MutableInteractionSource() }
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(5.dp)) {
        Surface(
            onClick = onClick,
            interactionSource = interaction,
            shape = CircleShape,
            color = if (active) activeBg else colors.glassSurface,
            border = BorderStroke(1.dp, if (active) activeBorder else colors.glassStroke),
            shadowElevation = 0.dp,
            tonalElevation = 0.dp,
            modifier = Modifier
                .size(54.dp)
                .rokBotPressScale(pressedScale = 0.94f, interactionSource = interaction)
                .rokBotSoftShadow(isCircle = true)
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = icon,
                    contentDescription = label,
                    tint = if (active) activeTint else colors.textPrimary,
                    modifier = Modifier.size(23.dp)
                )
            }
        }
        Text(label, color = colors.textSecondary, fontSize = 11.5.sp)
    }
}

@Composable
private fun VoicePillChip(
    label: String,
    selected: Boolean,
    accentColor: Color,
    onClick: () -> Unit
) {
    val colors = RokBotPalette
    Surface(
        onClick = onClick,
        shape = RoundedCornerShape(RokBotRadius.pill),
        color = if (selected) accentColor.copy(alpha = 0.14f) else colors.bgCard,
        border = BorderStroke(
            width = if (selected) 1.5.dp else RokBotSize.border,
            color = if (selected) accentColor else colors.border
        )
    ) {
        Text(
            text = label,
            color = if (selected) accentColor else colors.textPrimary,
            fontSize = 12.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            modifier = Modifier.padding(horizontal = 11.dp, vertical = 5.dp)
        )
    }
}

private fun formatSpeedLabel(speed: Float): String {
    val rounded = (speed * 100f).roundToInt()
    return when {
        rounded == 100 -> "1×"
        rounded == 200 -> "2×"
        rounded % 10 == 0 -> "%.1f×".format(speed)
        else -> "%.2f×".format(speed)
    }
}

internal suspend fun joinWritersAndReleaseAudioTrack(
    writerJobs: List<Job?>,
    timeoutMs: Long = 2_000L,
    onRelease: () -> Unit
) {
    try {
        withTimeoutOrNull(timeoutMs) {
            writerJobs.forEach { it?.join() }
        }
    } finally {
        onRelease()
    }
}

internal data class VoiceAudioRoutingState(
    val route: VoiceAudioRoute = VoiceAudioRoute.SPEAKER,
    val bluetoothAvailable: Boolean = false,
    val wiredAvailable: Boolean = false
)

internal fun resolveAudioRouteOnDeviceChange(
    current: VoiceAudioRoutingState,
    btConnected: Boolean,
    wiredConnected: Boolean
): VoiceAudioRoutingState {
    val nextRoute = when {
        // Newly connected Bluetooth headset takes precedence mid-call.
        !current.bluetoothAvailable && btConnected -> VoiceAudioRoute.BLUETOOTH
        // Bluetooth disconnected while active -> cleanly fall back to wired earpiece or speaker.
        current.route == VoiceAudioRoute.BLUETOOTH && !btConnected ->
            if (wiredConnected) VoiceAudioRoute.EARPIECE else VoiceAudioRoute.SPEAKER
        // Wired headset connected while on speaker (and no Bluetooth) -> route to wired earpiece.
        !current.wiredAvailable && wiredConnected && current.route == VoiceAudioRoute.SPEAKER && !btConnected ->
            VoiceAudioRoute.EARPIECE
        // Wired headset unplugged while auto-routed to wired earpiece -> fall back to speaker.
        current.wiredAvailable && !wiredConnected && current.route == VoiceAudioRoute.EARPIECE && !btConnected ->
            VoiceAudioRoute.SPEAKER
        else -> current.route
    }
    return VoiceAudioRoutingState(
        route = nextRoute,
        bluetoothAvailable = btConnected,
        wiredAvailable = wiredConnected
    )
}

internal fun isBluetoothCommunicationDeviceType(type: Int): Boolean =
    type == AudioDeviceInfo.TYPE_BLUETOOTH_SCO ||
        type == AudioDeviceInfo.TYPE_BLE_HEADSET ||
        type == AudioDeviceInfo.TYPE_BLE_SPEAKER

internal fun isWiredCommunicationDeviceType(type: Int): Boolean =
    type == AudioDeviceInfo.TYPE_USB_HEADSET ||
        type == AudioDeviceInfo.TYPE_WIRED_HEADSET ||
        type == AudioDeviceInfo.TYPE_WIRED_HEADPHONES

internal fun selectCommunicationDeviceType(
    availableTypes: List<Int>,
    route: VoiceAudioRoute
): Int? {
    val priorityOrder = when (route) {
        VoiceAudioRoute.BLUETOOTH -> listOf(
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            AudioDeviceInfo.TYPE_BLE_HEADSET,
            AudioDeviceInfo.TYPE_BLE_SPEAKER,
            AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
        )
        VoiceAudioRoute.EARPIECE -> listOf(
            AudioDeviceInfo.TYPE_USB_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADSET,
            AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
            AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
        )
        VoiceAudioRoute.SPEAKER -> listOf(
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
        )
    }
    for (candidate in priorityOrder) {
        if (availableTypes.contains(candidate)) return candidate
    }
    return null
}

private fun hasBluetoothCommunicationDevice(audioMgr: AudioManager?): Boolean {
    if (audioMgr == null) return false
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        runCatching {
            audioMgr.availableCommunicationDevices.any { isBluetoothCommunicationDeviceType(it.type) }
        }.getOrDefault(false)
    } else {
        runCatching {
            val outputs = audioMgr.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
            outputs.any { isBluetoothCommunicationDeviceType(it.type) } ||
                @Suppress("DEPRECATION") audioMgr.isBluetoothScoOn
        }.getOrDefault(false)
    }
}

private fun hasWiredCommunicationDevice(audioMgr: AudioManager?): Boolean {
    if (audioMgr == null) return false
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        runCatching {
            audioMgr.availableCommunicationDevices.any { isWiredCommunicationDeviceType(it.type) }
        }.getOrDefault(false)
    } else {
        runCatching {
            val outputs = audioMgr.getDevices(AudioManager.GET_DEVICES_OUTPUTS)
            outputs.any { isWiredCommunicationDeviceType(it.type) } ||
                @Suppress("DEPRECATION") audioMgr.isWiredHeadsetOn
        }.getOrDefault(false)
    }
}

private fun applyAudioRoutingCompat(audioMgr: AudioManager?, route: VoiceAudioRoute) {
    if (audioMgr == null) return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        runCatching {
            val devices = audioMgr.availableCommunicationDevices
            val targetType = selectCommunicationDeviceType(devices.map { it.type }, route)
            val target = targetType?.let { wanted -> devices.firstOrNull { it.type == wanted } }
            if (target != null) {
                audioMgr.setCommunicationDevice(target)
            } else {
                audioMgr.clearCommunicationDevice()
            }
        }
    } else {
        @Suppress("DEPRECATION")
        runCatching {
            when (route) {
                VoiceAudioRoute.BLUETOOTH -> {
                    audioMgr.isSpeakerphoneOn = false
                    audioMgr.startBluetoothSco()
                    audioMgr.isBluetoothScoOn = true
                }
                VoiceAudioRoute.SPEAKER -> {
                    audioMgr.isBluetoothScoOn = false
                    audioMgr.stopBluetoothSco()
                    audioMgr.isSpeakerphoneOn = true
                }
                VoiceAudioRoute.EARPIECE -> {
                    audioMgr.isBluetoothScoOn = false
                    audioMgr.stopBluetoothSco()
                    audioMgr.isSpeakerphoneOn = false
                }
            }
        }
    }
}

private fun clearAudioRoutingCompat(audioMgr: AudioManager?) {
    if (audioMgr == null) return
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        runCatching { audioMgr.clearCommunicationDevice() }
    } else {
        @Suppress("DEPRECATION")
        runCatching {
            audioMgr.isBluetoothScoOn = false
            audioMgr.stopBluetoothSco()
            audioMgr.isSpeakerphoneOn = false
        }
    }
}

private fun playVoiceCallChime(isConnect: Boolean) {
    runCatching {
        val pcm = synthesizeChimePcm16(isConnect = isConnect, sampleRate = VOICE_SAMPLE_RATE_HZ)
        val attrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build()
        val format = AudioFormat.Builder()
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setSampleRate(VOICE_SAMPLE_RATE_HZ)
            .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
            .build()
        val track = AudioTrack.Builder()
            .setAudioAttributes(attrs)
            .setAudioFormat(format)
            .setBufferSizeInBytes(pcm.size)
            .setTransferMode(AudioTrack.MODE_STATIC)
            .build()
        track.write(pcm, 0, pcm.size)
        track.play()
        val durMs = (pcm.size * 1000L) / (VOICE_SAMPLE_RATE_HZ * 2L)
        Thread.sleep(durMs + 40L)
        track.stop()
        track.release()
    }
}

/**
 * Resamples signed 16-bit LE PCM from arbitrary sampleRate/channels into 24kHz mono PCM16LE
 * so decoded sentence chunks can be written directly to the persistent call AudioTrack with
 * zero per-sentence track teardown or tail clipping.
 */
internal fun resamplePcm16ToMono24k(
    input: ByteArray,
    inputLength: Int,
    inputSampleRate: Int,
    inputChannels: Int
): ByteArray {
    val safeLen = inputLength.coerceIn(0, input.size)
    val safeCh = inputChannels.coerceAtLeast(1)
    val safeRate = inputSampleRate.coerceAtLeast(8_000)
    val frameBytes = safeCh * 2
    val alignedLen = safeLen - (safeLen % frameBytes)
    if (alignedLen <= 0) return ByteArray(0)

    if (safeRate == VOICE_SAMPLE_RATE_HZ && safeCh == 1) {
        return if (alignedLen == input.size) input else input.copyOf(alignedLen)
    }

    val inFrames = alignedLen / frameBytes
    val mono = FloatArray(inFrames)
    for (f in 0 until inFrames) {
        var sum = 0f
        val base = f * frameBytes
        for (c in 0 until safeCh) {
            val off = base + c * 2
            val lo = input[off].toInt() and 0xff
            val hi = input[off + 1].toInt()
            val sample = ((hi shl 8) or lo).toShort()
            sum += sample.toFloat()
        }
        mono[f] = sum / safeCh.toFloat()
    }

    if (safeRate == VOICE_SAMPLE_RATE_HZ) {
        val out = ByteArray(inFrames * 2)
        for (i in 0 until inFrames) {
            val v = mono[i].roundToInt().coerceIn(-32768, 32767)
            out[i * 2] = (v and 0xff).toByte()
            out[i * 2 + 1] = ((v ushr 8) and 0xff).toByte()
        }
        return out
    }

    val outFrames = ((inFrames.toLong() * VOICE_SAMPLE_RATE_HZ.toLong()) + (safeRate / 2L)) / safeRate.toLong()
    val safeOutFrames = outFrames.coerceAtLeast(1L).toInt()
    val ratio = safeRate.toDouble() / VOICE_SAMPLE_RATE_HZ.toDouble()
    val out = ByteArray(safeOutFrames * 2)
    for (i in 0 until safeOutFrames) {
        val srcPos = i * ratio
        val idx0 = srcPos.toInt().coerceIn(0, inFrames - 1)
        val idx1 = (idx0 + 1).coerceAtMost(inFrames - 1)
        val frac = (srcPos - idx0).toFloat()
        val interpolated = mono[idx0] * (1f - frac) + mono[idx1] * frac
        val v = interpolated.roundToInt().coerceIn(-32768, 32767)
        out[i * 2] = (v and 0xff).toByte()
        out[i * 2 + 1] = ((v ushr 8) and 0xff).toByte()
    }
    return out
}

internal fun calculateAudioTrackDrainWaitMs(
    writtenFrames: Long,
    playbackHeadFrames: Long,
    sampleRate: Int,
    maxWaitMs: Long = 1_500L
): Long {
    val safeRate = sampleRate.coerceAtLeast(8_000).toLong()
    val remaining = (writtenFrames - playbackHeadFrames).coerceAtLeast(0L)
    if (remaining == 0L) return 0L
    return ((remaining * 1000L + safeRate - 1L) / safeRate).coerceIn(0L, maxWaitMs.coerceAtLeast(0L))
}

private fun awaitAudioTrackDrain(
    track: AudioTrack?,
    targetFrames: Long,
    sampleRate: Int,
    shouldContinue: () -> Boolean
) {
    if (track == null || targetFrames <= 0L) return
    val initialHead = runCatching { track.playbackHeadPosition.toLong() and 0xFFFFFFFFL }.getOrDefault(targetFrames)
    val initialWaitMs = calculateAudioTrackDrainWaitMs(targetFrames, initialHead, sampleRate, maxWaitMs = 30_000L)
    val deadlineMs = System.currentTimeMillis() + maxOf(1_500L, initialWaitMs + 1_500L)
    var lastHead = -1L
    var lastProgressMs = System.currentTimeMillis()
    while (shouldContinue() && System.currentTimeMillis() < deadlineMs) {
        val head = runCatching { track.playbackHeadPosition.toLong() and 0xFFFFFFFFL }.getOrDefault(targetFrames)
        if (head >= targetFrames) break
        val waitMs = calculateAudioTrackDrainWaitMs(targetFrames, head, sampleRate, maxWaitMs = 30_000L)
        if (waitMs <= 0L) break
        val now = System.currentTimeMillis()
        if (head != lastHead) {
            lastHead = head
            lastProgressMs = now
        } else if (now - lastProgressMs > 600L) {
            break
        }
        try {
            Thread.sleep(20L)
        } catch (_: InterruptedException) {
            break
        }
    }
}

/**
 * Writes a synthesized `voice_live_*` audio chunk into [cacheDir] and guarantees deletion
 * when [block] finishes, throws, or is cancelled via coroutine teardown.
 */
internal suspend fun <T> withVoiceLiveTempFile(
    cacheDir: File,
    ext: String,
    bytes: ByteArray,
    block: suspend (File) -> T
): T {
    val safeExt = ext.trim().trimStart('.').replace(Regex("[^A-Za-z0-9]"), "").ifEmpty { "mp3" }
    var tempFile: File? = null
    return try {
        val file = withContext(Dispatchers.IO) {
            File(cacheDir, "voice_live_${System.currentTimeMillis()}.$safeExt").also { f ->
                tempFile = f
                FileOutputStream(f).use { it.write(bytes) }
            }
        }
        block(file)
    } finally {
        tempFile?.let { f ->
            runCatching { f.delete() }
        }
    }
}

/**
 * Decodes synthesized MP3/WAV via MediaExtractor + MediaCodec and plays directly through the
 * persistent call AudioTrack (resampled to 24kHz mono PCM16) so consecutive sentences never
 * chop trailing audio via per-chunk pause()/flush(). Falls back to a drained local track only
 * if no shared track is available, returning false if codec decode isn't possible.
 */
private fun playFileAsPcmWithRealRms(
    file: File,
    sharedTrack: AudioTrack? = null,
    onSharedTrackFramesWritten: (Long) -> Unit = {},
    shouldContinue: () -> Boolean,
    onPlaybackStarted: () -> Unit,
    onPcmPlayed: (eq24kBytes: Long, rms: Float) -> Unit
): Boolean {
    val extractor = MediaExtractor()
    var codec: MediaCodec? = null
    var localTrack: AudioTrack? = null
    var localWrittenFrames = 0L
    var localSampleRate = VOICE_SAMPLE_RATE_HZ
    var playbackStartedNotified = false
    return try {
        extractor.setDataSource(file.absolutePath)
        var audioTrackIdx = -1
        var format: MediaFormat? = null
        for (i in 0 until extractor.trackCount) {
            val fmt = extractor.getTrackFormat(i)
            val mime = fmt.getString(MediaFormat.KEY_MIME).orEmpty()
            if (mime.startsWith("audio/")) {
                audioTrackIdx = i
                format = fmt
                break
            }
        }
        if (audioTrackIdx < 0 || format == null) return false
        val mime = format.getString(MediaFormat.KEY_MIME) ?: return false
        extractor.selectTrack(audioTrackIdx)

        var sampleRate = if (format.containsKey(MediaFormat.KEY_SAMPLE_RATE)) format.getInteger(MediaFormat.KEY_SAMPLE_RATE) else VOICE_SAMPLE_RATE_HZ
        var channels = if (format.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) format.getInteger(MediaFormat.KEY_CHANNEL_COUNT) else 1

        codec = MediaCodec.createDecoderByType(mime)
        codec.configure(format, null, null, 0)
        codec.start()

        fun ensureLocalTrack(sr: Int, ch: Int): AudioTrack {
            val existing = localTrack
            if (existing != null) return existing
            localSampleRate = sr.coerceAtLeast(8_000)
            val mask = if (ch >= 2) AudioFormat.CHANNEL_OUT_STEREO else AudioFormat.CHANNEL_OUT_MONO
            val minBuf = AudioTrack.getMinBufferSize(sr, mask, AudioFormat.ENCODING_PCM_16BIT).coerceAtLeast(sr)
            val created = AudioTrack.Builder()
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build()
                )
                .setAudioFormat(
                    AudioFormat.Builder()
                        .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                        .setSampleRate(sr)
                        .setChannelMask(mask)
                        .build()
                )
                .setBufferSizeInBytes(maxOf(minBuf * 2, 4096))
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build()
            created.play()
            localTrack = created
            if (!playbackStartedNotified) {
                playbackStartedNotified = true
                onPlaybackStarted()
            }
            return created
        }

        val info = MediaCodec.BufferInfo()
        var inputDone = false
        var outputDone = false
        var totalWritten = 0L
        while (!outputDone && shouldContinue()) {
            if (!inputDone) {
                val inIdx = codec.dequeueInputBuffer(10_000)
                if (inIdx >= 0) {
                    val buf = codec.getInputBuffer(inIdx)
                    val sampleSize = if (buf != null) extractor.readSampleData(buf, 0) else -1
                    if (sampleSize < 0) {
                        codec.queueInputBuffer(inIdx, 0, 0, 0L, MediaCodec.BUFFER_FLAG_END_OF_STREAM)
                        inputDone = true
                    } else {
                        codec.queueInputBuffer(inIdx, 0, sampleSize, extractor.sampleTime, 0)
                        extractor.advance()
                    }
                }
            }

            val outIdx = codec.dequeueOutputBuffer(info, 10_000)
            when {
                outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED -> {
                    val outFmt = codec.outputFormat
                    if (outFmt.containsKey(MediaFormat.KEY_SAMPLE_RATE)) {
                        sampleRate = outFmt.getInteger(MediaFormat.KEY_SAMPLE_RATE)
                    }
                    if (outFmt.containsKey(MediaFormat.KEY_CHANNEL_COUNT)) {
                        channels = outFmt.getInteger(MediaFormat.KEY_CHANNEL_COUNT)
                    }
                }
                outIdx >= 0 -> {
                    val outBuf = codec.getOutputBuffer(outIdx)
                    if (outBuf != null && info.size > 0 && shouldContinue()) {
                        outBuf.position(info.offset)
                        outBuf.limit(info.offset + info.size)
                        val pcm = ByteArray(info.size)
                        outBuf.get(pcm)
                        if (sharedTrack != null) {
                            val resampled = resamplePcm16ToMono24k(pcm, pcm.size, sampleRate, channels)
                            if (resampled.isNotEmpty()) {
                                if (sharedTrack.playState != AudioTrack.PLAYSTATE_PLAYING) {
                                    runCatching { sharedTrack.play() }
                                }
                                if (!playbackStartedNotified) {
                                    playbackStartedNotified = true
                                    onPlaybackStarted()
                                }
                                val written = sharedTrack.write(resampled, 0, resampled.size)
                                if (written > 0) {
                                    totalWritten += written.toLong()
                                    onSharedTrackFramesWritten((written / 2).toLong())
                                    val rms = computePcm16Rms(resampled, written)
                                    onPcmPlayed(written.toLong(), rms)
                                }
                            }
                        } else {
                            val activeTrack = ensureLocalTrack(sampleRate, channels)
                            val written = activeTrack.write(pcm, 0, pcm.size)
                            if (written > 0) {
                                totalWritten += written.toLong()
                                localWrittenFrames += (written / (channels.coerceAtLeast(1) * 2)).toLong()
                                val rms = computePcm16Rms(pcm, written)
                                val eq24kBytes = (written.toLong() * VOICE_SAMPLE_RATE_HZ) /
                                    (sampleRate.coerceAtLeast(8000).toLong() * channels.coerceAtLeast(1))
                                onPcmPlayed(eq24kBytes, rms)
                            }
                        }
                    }
                    codec.releaseOutputBuffer(outIdx, false)
                    if ((info.flags and MediaCodec.BUFFER_FLAG_END_OF_STREAM) != 0) {
                        outputDone = true
                    }
                }
            }
        }
        totalWritten > 0L
    } catch (_: Throwable) {
        false
    } finally {
        localTrack?.let { lt ->
            runCatching {
                if (shouldContinue()) {
                    awaitAudioTrackDrain(lt, localWrittenFrames, localSampleRate, shouldContinue)
                } else {
                    lt.pause()
                    lt.flush()
                }
                lt.stop()
                lt.release()
            }
        }
        runCatching {
            codec?.stop()
            codec?.release()
        }
        runCatching { extractor.release() }
    }
}

private class MicCaptureSession(
    val recorder: AudioRecord,
    val aec: AcousticEchoCanceler?,
    val agc: AutomaticGainControl?,
    val ns: NoiseSuppressor?
) {
    fun release() {
        runCatching { aec?.release() }
        runCatching { agc?.release() }
        runCatching { ns?.release() }
        runCatching {
            recorder.stop()
            recorder.release()
        }
    }
}

@SuppressLint("MissingPermission")
private fun createMicCaptureSession(sampleRate: Int): MicCaptureSession {
    val minBuf = AudioRecord.getMinBufferSize(
        sampleRate,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT
    )
    if (minBuf <= 0) error("AudioRecord unsupported")
    val recorder = AudioRecord(
        MediaRecorder.AudioSource.VOICE_COMMUNICATION,
        sampleRate,
        AudioFormat.CHANNEL_IN_MONO,
        AudioFormat.ENCODING_PCM_16BIT,
        maxOf(minBuf, sampleRate / 2)
    )
    if (recorder.state != AudioRecord.STATE_INITIALIZED) {
        recorder.release()
        error("AudioRecord failed to initialize")
    }
    val sessionId = recorder.audioSessionId
    val aec = runCatching {
        if (AcousticEchoCanceler.isAvailable()) {
            AcousticEchoCanceler.create(sessionId)?.apply { enabled = true }
        } else null
    }.getOrNull()
    val agc = runCatching {
        if (AutomaticGainControl.isAvailable()) {
            AutomaticGainControl.create(sessionId)?.apply { enabled = true }
        } else null
    }.getOrNull()
    val ns = runCatching {
        if (NoiseSuppressor.isAvailable()) {
            NoiseSuppressor.create(sessionId)?.apply { enabled = true }
        } else null
    }.getOrNull()
    recorder.startRecording()
    return MicCaptureSession(recorder, aec, agc, ns)
}

@SuppressLint("MissingPermission")
private suspend fun streamMicPcmWithEffects(
    sampleRate: Int,
    isMutedProvider: () -> Boolean,
    onLevel: (Float, Long) -> Unit,
    onChunk: (ByteArray) -> Unit
) {
    var session = createMicCaptureSession(sampleRate)
    val chunkBytes = ByteArray(sampleRate / 10 * 2) // 100ms PCM16
    val defaultFrameMs = 100L
    var lastNonZeroAtMs = SystemClock.elapsedRealtime()
    var consecutiveRestarts = 0

    try {
        while (kotlinx.coroutines.currentCoroutineContext().isActive) {
            val read = session.recorder.read(chunkBytes, 0, chunkBytes.size)
            val nowMs = SystemClock.elapsedRealtime()
            if (read > 0) {
                lastNonZeroAtMs = nowMs
                consecutiveRestarts = 0
                val frameMs = ((read.toLong() * 1000L) / (sampleRate.toLong() * 2L)).coerceAtLeast(1L)
                if (!isMutedProvider()) {
                    val rms = computePcm16Rms(chunkBytes, read)
                    onLevel(rms, frameMs)
                    onChunk(if (read == chunkBytes.size) chunkBytes.copyOf() else chunkBytes.copyOf(read))
                } else {
                    onLevel(0f, frameMs)
                }
            } else {
                onLevel(0f, defaultFrameMs)
                if (shouldTriggerMicWatchdog(lastNonZeroAtMs, nowMs, VOICE_MIC_WATCHDOG_MS)) {
                    if (consecutiveRestarts < 3) {
                        consecutiveRestarts += 1
                        session.release()
                        delay(120L)
                        session = createMicCaptureSession(sampleRate)
                        lastNonZeroAtMs = SystemClock.elapsedRealtime()
                    } else {
                        error("AudioRecord stalled after watchdog restarts")
                    }
                } else {
                    delay(40L)
                }
            }
        }
    } finally {
        session.release()
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun VoiceTransferBotSheet(
    currentAgent: AgentSummary,
    candidates: List<AgentSummary>,
    gatewayUrl: String?,
    transferring: Boolean,
    onDismiss: () -> Unit,
    onSelectTarget: (AgentSummary, String?) -> Unit
) {
    val colors = RokBotPalette
    var reason by remember { mutableStateOf("") }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.bgHeader,
        shape = SquircleSheetShape(RokBotRadius.sheet)
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .padding(horizontal = 16.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp)
        ) {
            Text(
                text = tr("转接通话给其他 Bot", "Transfer Call to Another Bot"),
                color = colors.textPrimary,
                fontSize = 18.sp,
                fontWeight = FontWeight.Bold
            )
            Text(
                text = tr(
                    "当前通话（${currentAgent.name}）及实时转录上下文将无缝交接。",
                    "Active call with ${currentAgent.name} and live context will be handed off."
                ),
                color = colors.textSecondary,
                fontSize = 13.sp
            )
            OutlinedTextField(
                value = reason,
                onValueChange = { reason = it.take(120) },
                label = { Text(tr("转接备注（可选）", "Handoff note (optional)")) },
                singleLine = true,
                enabled = !transferring,
                modifier = Modifier.fillMaxWidth()
            )
            if (transferring) {
                LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            }
            if (candidates.isEmpty()) {
                Text(
                    text = tr("暂无其他可转接的 Bot", "No other Bots available to transfer"),
                    color = colors.textMuted,
                    fontSize = 13.sp,
                    modifier = Modifier.padding(vertical = 16.dp)
                )
            } else {
                LazyColumn(
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(max = 320.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp)
                ) {
                    items(candidates, key = { it.id }) { target ->
                        Surface(
                            onClick = { if (!transferring) onSelectTarget(target, reason.trim().takeIf { it.isNotEmpty() }) },
                            shape = SquircleShape(RokBotRadius.card),
                            color = colors.bgCard,
                            border = BorderStroke(RokBotSize.border, colors.border)
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp)
                            ) {
                                AgentAvatar(
                                    agent = target,
                                    allAgents = candidates,
                                    gatewayUrl = gatewayUrl,
                                    size = 38.dp
                                )
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = target.name.ifBlank { target.id },
                                        color = colors.textPrimary,
                                        fontSize = 14.5.sp,
                                        fontWeight = FontWeight.SemiBold,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis
                                    )
                                    if (target.title.isNotBlank()) {
                                        Text(
                                            text = target.title,
                                            color = colors.textSecondary,
                                            fontSize = 12.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis
                                        )
                                    }
                                }
                                Icon(
                                    imageVector = Icons.Rounded.SwapHoriz,
                                    contentDescription = null,
                                    tint = colors.blueAccent
                                )
                            }
                        }
                    }
                }
            }
            Spacer(Modifier.height(16.dp))
        }
    }
}
