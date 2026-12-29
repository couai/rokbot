package dev.rokbot.app.data.remote

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import dev.rokbot.app.BuildConfig
import dev.rokbot.app.data.model.BoxDiskPressure
import dev.rokbot.app.data.model.NotificationItem
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Call
import okhttp3.ConnectionPool
import okhttp3.Dispatcher
import okhttp3.OkHttpClient
import okhttp3.Request
import java.io.BufferedReader
import java.io.InputStreamReader
import java.nio.charset.StandardCharsets
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.min
import kotlin.random.Random

enum class StreamConnectionState {
    DISCONNECTED,
    CONNECTING,
    CONNECTED,
    RECONNECTING,
    PAUSED_BACKGROUND
}

internal const val SSE_HEADER_TIMEOUT_MS = 6_000L
internal const val SSE_READ_TIMEOUT_SECONDS = 50L

internal fun shouldEmitReconnectingState(attemptAfterFailure: Int): Boolean =
    attemptAfterFailure >= 2

internal fun isIntentionalWake(seenSeq: Long, currentSeq: Long): Boolean =
    currentSeq != seenSeq

internal suspend fun awaitBackoffOrWakeSeq(
    delayMs: Long,
    seqFlow: StateFlow<Long>,
    seenSeq: Long
): Boolean {
    if (seqFlow.value != seenSeq) return true
    if (delayMs <= 0L) return false
    return withTimeoutOrNull(delayMs) {
        seqFlow.first { it != seenSeq }
    } != null
}

internal fun computeSseReconnectDelayMs(
    attempt: Int,
    baseRetryMs: Long,
    jitterFactor: Double
): Long {
    val clampedJitter = jitterFactor.coerceIn(0.0, 1.0)
    if (attempt <= 1) {
        return 400L + (clampedJitter * 300.0).toLong()
    }
    val maxDelay = min(30_000L, baseRetryMs.coerceAtLeast(500L) * (1L shl min(attempt - 2, 5)))
    val minDelay = maxDelay / 2L
    return minDelay + (clampedJitter * (maxDelay - minDelay)).toLong()
}

class HostEventStream(
    private val context: Context,
    private val baseClient: OkHttpClient,
    private val resolveGatewayUrl: suspend (Boolean) -> String?
) {
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private val sseClient: OkHttpClient = baseClient.newBuilder()
        .dispatcher(
            Dispatcher().apply {
                maxRequests = 16
                maxRequestsPerHost = 8
            }
        )
        .connectionPool(ConnectionPool(4, 5, TimeUnit.MINUTES))
        .readTimeout(SSE_READ_TIMEOUT_SECONDS, TimeUnit.SECONDS)
        .connectTimeout(8, TimeUnit.SECONDS)
        .build()

    private val _connectionState = MutableStateFlow(StreamConnectionState.DISCONNECTED)
    val connectionState: StateFlow<StreamConnectionState> = _connectionState.asStateFlow()

    private val _events = MutableSharedFlow<HostEvent>(extraBufferCapacity = 256)
    val events: SharedFlow<HostEvent> = _events.asSharedFlow()

    private val _notifications = MutableSharedFlow<NotificationItem>(extraBufferCapacity = 64)
    val notifications: SharedFlow<NotificationItem> = _notifications.asSharedFlow()

    private val _diskPressure = MutableStateFlow<BoxDiskPressure?>(null)
    val diskPressure: StateFlow<BoxDiskPressure?> = _diskPressure.asStateFlow()

    private val eventsWakeSeq = MutableStateFlow(0L)
    private val notifWakeSeq = MutableStateFlow(0L)
    private val eventsWakeCounter = AtomicLong(0L)
    private val notifWakeCounter = AtomicLong(0L)

    @Volatile
    private var forceGatewayRefresh = false
    @Volatile
    private var resetAttemptOnWake = false
    @Volatile
    private var isForeground = false
    private val foregroundFlow = MutableStateFlow(false)
    @Volatile
    private var started = false
    @Volatile
    private var lastEventId: String? = null
    @Volatile
    private var lastNotificationId: String? =
        runCatching { Storage.getStringPref(context, PREF_LAST_NOTIF_ID, "") }.getOrNull()?.takeIf { it.isNotBlank() }
    private val seenNotificationIdsLock = Any()
    private val seenNotificationIds = LinkedHashSet<String>()
    @Volatile
    private var activeEventsCall: Call? = null
    @Volatile
    private var activeNotifCall: Call? = null
    @Volatile
    private var lastActivityMs: Long = 0L
    @Volatile
    private var activeConnectStartedAtMs: Long = 0L

    private var mainJob: Job? = null
    private var notifJob: Job? = null
    private var networkRegistered = false

    private val networkCallback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            triggerReconnect()
        }
    }

    fun currentLastEventId(): String? = lastEventId

    fun start() {
        if (started) return
        started = true
        registerNetworkCallback()
        mainJob = scope.launch { runEventsLoop() }
        notifJob = scope.launch { runNotificationsLoop() }
    }

    fun stop() {
        started = false
        foregroundFlow.value = true
        unregisterNetworkCallback()
        mainJob?.cancel()
        notifJob?.cancel()
        activeEventsCall?.cancel()
        activeNotifCall?.cancel()
        _connectionState.value = StreamConnectionState.DISCONNECTED
    }

    private fun evictConnectionPoolsAsync() {
        scope.launch(Dispatchers.IO) {
            runCatching { sseClient.connectionPool.evictAll() }
        }
    }

    private fun bumpEventsWake(): Long =
        eventsWakeCounter.incrementAndGet().also { eventsWakeSeq.value = it }

    private fun bumpNotifWake(): Long =
        notifWakeCounter.incrementAndGet().also { notifWakeSeq.value = it }

    fun isEventsStreamStale(maxIdleMs: Long = 20_000L): Boolean {
        if (_connectionState.value != StreamConnectionState.CONNECTED) return true
        val last = lastActivityMs
        return last == 0L || (System.currentTimeMillis() - last) >= maxIdleMs
    }

    fun isConnectAttemptStale(graceMs: Long = 2_500L): Boolean {
        if (_connectionState.value != StreamConnectionState.CONNECTING) return true
        val startedAt = activeConnectStartedAtMs
        return startedAt == 0L || (System.currentTimeMillis() - startedAt) >= graceMs
    }

    fun setForeground(foreground: Boolean) {
        val changed = isForeground != foreground
        if (foreground) {
            val shouldBreakCurrent = changed || isEventsStreamStale(20_000L)
            if (shouldBreakCurrent) {
                forceGatewayRefresh = true
            }
            resetAttemptOnWake = true
            evictConnectionPoolsAsync()
            // Bump wake sequences BEFORE cancelling calls so unwinding loops observe the intentional wake.
            if (shouldBreakCurrent) {
                bumpEventsWake()
                bumpNotifWake()
                activeEventsCall?.cancel()
                activeNotifCall?.cancel()
            }
            isForeground = true
            foregroundFlow.value = true
        } else {
            isForeground = false
            foregroundFlow.value = false
            if (changed) {
                bumpEventsWake()
                bumpNotifWake()
                activeEventsCall?.cancel()
                activeNotifCall?.cancel()
                if (_connectionState.value != StreamConnectionState.DISCONNECTED) {
                    _connectionState.value = StreamConnectionState.PAUSED_BACKGROUND
                }
            }
        }
    }

    fun triggerReconnect(forceRefresh: Boolean = true) {
        if (forceRefresh) {
            forceGatewayRefresh = true
        }
        resetAttemptOnWake = true
        evictConnectionPoolsAsync()
        bumpEventsWake()
        bumpNotifWake()
        activeEventsCall?.cancel()
        activeNotifCall?.cancel()
    }

    fun resetSession() {
        lastEventId = null
        lastNotificationId = null
        runCatching { Storage.setStringPref(context, PREF_LAST_NOTIF_ID, "") }
        synchronized(seenNotificationIdsLock) { seenNotificationIds.clear() }
        _diskPressure.value = null
        triggerReconnect()
        activeNotifCall?.cancel()
    }

    private suspend fun runEventsLoop() {
        var baseRetryMs = 1000L
        var attempt = 0
        while (scope.isActive && started) {
            if (!Storage.isPaired(context)) {
                _connectionState.value = StreamConnectionState.DISCONNECTED
                delay(1500)
                continue
            }
            if (!isForeground) {
                attempt = 0
                _connectionState.value = StreamConnectionState.PAUSED_BACKGROUND
                foregroundFlow.first { it || !started }
                attempt = 0
                forceGatewayRefresh = true
                resetAttemptOnWake = false
                continue
            }

            if (resetAttemptOnWake) {
                attempt = 0
                resetAttemptOnWake = false
            }

            val loopWakeSeq = eventsWakeSeq.value
            val token = Storage.getToken(context)
            val shouldForce = forceGatewayRefresh
            forceGatewayRefresh = false
            val gateway = resolveGatewayUrl(shouldForce)?.trimEnd('/')
            if (token.isNullOrBlank() || gateway.isNullOrBlank()) {
                attempt++
                _connectionState.value = if (shouldEmitReconnectingState(attempt)) {
                    StreamConnectionState.RECONNECTING
                } else {
                    StreamConnectionState.CONNECTING
                }
                val woken = awaitBackoffOrWakeSeq(1500L, eventsWakeSeq, loopWakeSeq)
                if (woken && resetAttemptOnWake) {
                    attempt = 0
                    resetAttemptOnWake = false
                    forceGatewayRefresh = true
                }
                continue
            }

            _connectionState.value = if (shouldEmitReconnectingState(attempt)) {
                StreamConnectionState.RECONNECTING
            } else {
                StreamConnectionState.CONNECTING
            }
            val connectedAtMs = System.currentTimeMillis()
            var streamFailed = false
            var receivedData = false

            val url = "$gateway/events"
            val reqBuilder = Request.Builder()
                .url(url)
                .header("Authorization", "Bearer $token")
                .header("Accept", "text/event-stream")
                .header("x-sand-slim-avatars", "1")
                .header("x-rokbot-client", "rokbot-android-native/${BuildConfig.VERSION_NAME}")
            lastEventId?.let { reqBuilder.header("Last-Event-ID", it) }

            val call = sseClient.newCall(reqBuilder.build())
            activeEventsCall = call
            activeConnectStartedAtMs = System.currentTimeMillis()
            var watchdogJob: Job? = null
            var headerTimeoutJob: Job? = null
            try {
                headerTimeoutJob = scope.launch {
                    delay(SSE_HEADER_TIMEOUT_MS)
                    call.cancel()
                }
                val resp = call.execute()
                headerTimeoutJob.cancel()
                headerTimeoutJob = null
                resp.use { r ->
                    if (!r.isSuccessful) {
                        streamFailed = true
                    } else {
                        val body = r.body
                        if (body == null) {
                            streamFailed = true
                        } else {
                            activeConnectStartedAtMs = 0L
                            _connectionState.value = StreamConnectionState.CONNECTED
                            lastActivityMs = System.currentTimeMillis()
                            watchdogJob = scope.launch {
                                while (isActive) {
                                    delay(5000)
                                    val silence = System.currentTimeMillis() - lastActivityMs
                                    if (silence >= 45_000L) {
                                        call.cancel()
                                        break
                                    }
                                }
                            }
                            val reader = BufferedReader(InputStreamReader(body.byteStream(), StandardCharsets.UTF_8))
                            val parser = SseLineParser()
                            while (scope.isActive && isForeground && started) {
                                val line = reader.readLine() ?: break
                                if (!receivedData) {
                                    receivedData = true
                                    attempt = 0
                                }
                                lastActivityMs = System.currentTimeMillis()
                                when (val out = parser.feedLine(line)) {
                                    is SseParserOutput.Retry -> baseRetryMs = out.retryMs.coerceIn(500L, 10_000L)
                                    is SseParserOutput.Comment -> Unit
                                    is SseParserOutput.Frame -> {
                                        out.frame.id?.let { lastEventId = it }
                                        val event = HostEventDecoder.decodeEventFrame(out.frame)
                                        if (event != null) {
                                            if (event is HostEvent.DiskPressureChanged) {
                                                _diskPressure.value = event.pressure
                                            }
                                            _events.emit(event)
                                        }
                                    }
                                    null -> Unit
                                }
                            }
                        }
                    }
                }
            } catch (_: Throwable) {
                streamFailed = true
            } finally {
                activeConnectStartedAtMs = 0L
                headerTimeoutJob?.cancel()
                watchdogJob?.cancel()
                if (activeEventsCall === call) activeEventsCall = null
            }

            if (!started || !isForeground) {
                attempt = 0
                continue
            }

            if (isIntentionalWake(loopWakeSeq, eventsWakeSeq.value)) {
                attempt = 0
                resetAttemptOnWake = false
                continue
            }

            if (streamFailed) {
                forceGatewayRefresh = true
                evictConnectionPoolsAsync()
                runCatching { dev.rokbot.nativeapp.TailcatManager.get().onRequestFailure(context) }
            }

            val healthyDuration = System.currentTimeMillis() - connectedAtMs
            if (healthyDuration >= 15_000L && !streamFailed) {
                attempt = 0
            } else {
                attempt++
            }

            val jitterDelay = computeSseReconnectDelayMs(attempt, baseRetryMs, Random.nextDouble())
            _connectionState.value = if (shouldEmitReconnectingState(attempt)) {
                StreamConnectionState.RECONNECTING
            } else {
                StreamConnectionState.CONNECTING
            }
            val wokenEarly = awaitBackoffOrWakeSeq(jitterDelay, eventsWakeSeq, loopWakeSeq)
            if (wokenEarly && resetAttemptOnWake) {
                attempt = 0
                resetAttemptOnWake = false
                forceGatewayRefresh = true
            }
        }
    }

    private suspend fun runNotificationsLoop() {
        var attempt = 0
        var notifForceRefresh = false
        while (scope.isActive && started) {
            val loopNotifSeq = notifWakeSeq.value
            if (!Storage.isPaired(context)) {
                awaitBackoffOrWakeSeq(2500L, notifWakeSeq, loopNotifSeq)
                continue
            }
            if (!isForeground) {
                attempt = 0
                foregroundFlow.first { it || !started }
                attempt = 0
                notifForceRefresh = true
                continue
            }
            val token = Storage.getToken(context)
            val shouldForce = notifForceRefresh
            notifForceRefresh = false
            val gateway = resolveGatewayUrl(shouldForce)?.trimEnd('/')
            if (token.isNullOrBlank() || gateway.isNullOrBlank()) {
                notifForceRefresh = true
                awaitBackoffOrWakeSeq(3000L, notifWakeSeq, loopNotifSeq)
                continue
            }
            val reqBuilder = Request.Builder()
                .url("$gateway/notifications/events")
                .header("Authorization", "Bearer $token")
                .header("Accept", "text/event-stream")
            if (isForeground) {
                reqBuilder.header("x-rokbot-foreground", "1")
            }
            lastNotificationId?.let { reqBuilder.header("Last-Event-ID", it) }

            val call = sseClient.newCall(reqBuilder.build())
            activeNotifCall = call
            if (!isForeground || !started) {
                call.cancel()
                if (activeNotifCall === call) activeNotifCall = null
                continue
            }
            val connectedAtMs = System.currentTimeMillis()
            var notifWatchdog: Job? = null
            var notifHeaderTimeoutJob: Job? = null
            try {
                notifHeaderTimeoutJob = scope.launch {
                    delay(SSE_HEADER_TIMEOUT_MS)
                    call.cancel()
                }
                val resp = call.execute()
                notifHeaderTimeoutJob.cancel()
                notifHeaderTimeoutJob = null
                resp.use { r ->
                    val body = r.body
                    if (r.isSuccessful && body != null) {
                        var lastNotifPing = System.currentTimeMillis()
                        notifWatchdog = scope.launch {
                            while (isActive) {
                                delay(10_000)
                                if (System.currentTimeMillis() - lastNotifPing >= 45_000L) {
                                    call.cancel()
                                    break
                                }
                            }
                        }
                        val reader = BufferedReader(InputStreamReader(body.byteStream(), StandardCharsets.UTF_8))
                        val parser = SseLineParser()
                        while (scope.isActive && isForeground && started) {
                            val line = reader.readLine() ?: break
                            lastNotifPing = System.currentTimeMillis()
                            when (val out = parser.feedLine(line)) {
                                is SseParserOutput.Frame -> {
                                    out.frame.id?.takeIf { it.isNotBlank() }?.let { id ->
                                        lastNotificationId = id
                                        runCatching { Storage.setStringPref(context, PREF_LAST_NOTIF_ID, id) }
                                    }
                                    HostEventDecoder.decodeNotificationFrame(out.frame)?.let { item ->
                                        val isDup = item.id.isNotBlank() && synchronized(seenNotificationIdsLock) {
                                            if (item.id in seenNotificationIds) {
                                                true
                                            } else {
                                                seenNotificationIds.add(item.id)
                                                if (seenNotificationIds.size > 200) {
                                                    val it = seenNotificationIds.iterator()
                                                    if (it.hasNext()) {
                                                        it.next()
                                                        it.remove()
                                                    }
                                                }
                                                false
                                            }
                                        }
                                        if (!isDup) {
                                            _notifications.emit(item)
                                        }
                                    }
                                }
                                else -> Unit
                            }
                        }
                    }
                }
            } catch (_: Throwable) {
                notifForceRefresh = true
                // Reconnect with backoff
            } finally {
                notifHeaderTimeoutJob?.cancel()
                notifWatchdog?.cancel()
                if (activeNotifCall === call) activeNotifCall = null
            }

            if (!started) break
            if (!isForeground) {
                attempt = 0
                continue
            }
            if (isIntentionalWake(loopNotifSeq, notifWakeSeq.value)) {
                attempt = 0
                notifForceRefresh = true
                continue
            }
            if (System.currentTimeMillis() - connectedAtMs >= 60_000L) {
                attempt = 0
            } else {
                attempt++
            }
            val backoff = min(30_000L, 1000L * (1L shl min(attempt, 5)))
            val woken = awaitBackoffOrWakeSeq(Random.nextLong(backoff / 2, backoff + 1), notifWakeSeq, loopNotifSeq)
            if (woken) {
                attempt = 0
                notifForceRefresh = true
            }
        }
    }

    private fun registerNetworkCallback() {
        if (networkRegistered) return
        runCatching {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
            val req = NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()
            cm.registerNetworkCallback(req, networkCallback)
            networkRegistered = true
        }
    }

    private fun unregisterNetworkCallback() {
        if (!networkRegistered) return
        runCatching {
            val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return
            cm.unregisterNetworkCallback(networkCallback)
            networkRegistered = false
        }
    }

    companion object {
        private const val PREF_LAST_NOTIF_ID = "sse_last_notification_id"
    }
}
