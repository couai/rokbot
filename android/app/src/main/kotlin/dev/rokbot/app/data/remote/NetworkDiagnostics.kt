package dev.rokbot.app.data.remote

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import java.io.IOException
import java.net.URI
import java.util.Base64
import java.util.concurrent.TimeUnit
import kotlin.math.max
import kotlin.math.round

data class DiagnosticCategoryResult(
    val ok: Boolean,
    val status: Int? = null,
    val latencyMs: Long,
    val detail: String
)

data class LatencyDiagnosticResult(
    val ok: Boolean,
    val latencyMs: Long,
    val detail: String,
    val samplesMs: List<Long>,
    val minMs: Long,
    val avgMs: Long,
    val maxMs: Long,
    val jitterMs: Long,
    val route: String
)

data class FallbackProbeResult(
    val url: String,
    val ok: Boolean,
    val status: Int? = null,
    val latencyMs: Long,
    val detail: String,
    val hostVersion: String? = null
)

data class SpeedtestReport(
    val ok: Boolean,
    val rttMs: Long,
    val downloadMbps: Double?,
    val uploadMbps: Double?,
    val error: String? = null,
    val route: String? = null
)

data class TailcatDiagnosticSnapshot(
    val enabled: Boolean,
    val state: String,
    val listening: Boolean,
    val path: String,
    val error: String?,
    val relayHint: String?
)

data class MobileNetworkDiagnosticsReport(
    val ok: Boolean,
    val timestampMs: Long,
    val gatewayUrl: String?,
    val effectiveUrl: String?,
    val routeLabel: String,
    val sseState: String,
    val lastEventId: String?,
    val hostVersion: String?,
    val tailcat: TailcatDiagnosticSnapshot?,
    val fallbackDirectProbe: FallbackProbeResult?,
    val api: DiagnosticCategoryResult,
    val sse: DiagnosticCategoryResult,
    val voiceWs: DiagnosticCategoryResult,
    val latency: LatencyDiagnosticResult,
    val probedViaTailcat: Boolean = false
)

private val IPV4_REGEX = Regex("""(?:^|[^0-9.])((?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d))(?:$|[^0-9.])""")
private val HOSTNAME_REGEX = Regex("""\b[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+\b""")
private val SECRET_KEY_VALUE_REGEX = Regex("""(?i)\b(bearer\s+[A-Za-z0-9._~+/=-]+|(?:token|privkey|discokey|psk|nodekey|secret|password)[:=][^\s,;'"&}]+)""")
private val LONG_BLOB_REGEX = Regex("""[A-Za-z0-9+/_-]{48,}={0,2}""")
private val TAILCAT_LINK_REGEX = Regex("""(?i)^(?:tailcat://connect/)?(tc[A-Za-z0-9_-]{20,})(?:\?.*)?$""")

private val OCTET_STREAM_TYPE = "application/octet-stream".toMediaType()
private val DIAG_JSON = Json { ignoreUnknownKeys = true; isLenient = true }

internal fun redactDiagnosticsText(raw: String): String {
    if (raw.isEmpty()) return raw
    return raw
        .replace(SECRET_KEY_VALUE_REGEX) { m ->
            val text = m.value
            when {
                text.startsWith("bearer ", ignoreCase = true) -> "Bearer <redacted>"
                text.contains(':') -> "${text.substringBefore(':')}:<redacted>"
                text.contains('=') -> "${text.substringBefore('=')}=<redacted>"
                else -> "<redacted>"
            }
        }
        .replace(LONG_BLOB_REGEX, "<redacted>")
}

/**
 * Extracts only a printable relay IPv4/hostname hint from a Tailcat link without exposing any keys.
 */
internal fun extractTailcatRelayHint(tailcatLink: String?): String? {
    val trimmed = tailcatLink?.trim().orEmpty()
    if (trimmed.isEmpty()) return null
    val token = TAILCAT_LINK_REGEX.matchEntire(trimmed)?.groupValues?.getOrNull(1) ?: return null
    val payload = token.removePrefix("tc").removePrefix("TC")
    if (payload.length < 16) return null
    val decoded = runCatching {
        val padded = payload + "=".repeat((4 - payload.length % 4) % 4)
        Base64.getUrlDecoder().decode(padded)
    }.getOrNull() ?: return null

    // Parse CBOR text strings accurately so framing bytes (e.g. map keys/length prefixes)
    // never concatenate onto relay hostnames or IPs.
    val strings = extractCborTextStrings(decoded)
    var hostnameHint: String? = null
    var ipv4Hint: String? = null
    var fallbackHost: String? = null
    var fallbackIp: String? = null

    for ((key, value) in strings) {
        val clean = value.trim()
        if (clean.isEmpty() || clean.equals("none", ignoreCase = true)) continue
        when (key) {
            "h" -> {
                if (ipv4Hint == null && IPV4_REGEX.matchEntire(clean) != null) {
                    ipv4Hint = clean
                } else if (hostnameHint == null && isValidRelayHost(clean)) {
                    hostnameHint = clean
                }
            }
            "4" -> if (ipv4Hint == null && IPV4_REGEX.matchEntire(clean) != null) ipv4Hint = clean
            else -> {
                if (fallbackIp == null && IPV4_REGEX.matchEntire(clean) != null) {
                    fallbackIp = clean
                } else if (fallbackHost == null && isValidRelayHost(clean)) {
                    fallbackHost = clean
                }
            }
        }
    }
    return ipv4Hint ?: hostnameHint ?: fallbackIp ?: fallbackHost
}

private fun isValidRelayHost(candidate: String): Boolean {
    val match = HOSTNAME_REGEX.matchEntire(candidate) ?: return false
    val host = match.value
    val lower = host.lowercase()
    return !lower.endsWith(".local") && host.any { it.isLetter() }
}

private fun extractCborTextStrings(data: ByteArray): List<Pair<String?, String>> {
    val out = mutableListOf<Pair<String?, String>>()
    var pos = 0
    var aborted = false

    fun readArg(ai: Int): Long? {
        if (ai < 24) return ai.toLong()
        val extra = when (ai) {
            24 -> 1
            25 -> 2
            26 -> 4
            27 -> 8
            else -> return null
        }
        if (pos + extra > data.size) return null
        var v = 0L
        for (i in 0 until extra) {
            v = (v shl 8) or (data[pos + i].toInt() and 0xFF).toLong()
        }
        pos += extra
        return v
    }

    fun walk(currentKey: String?, depth: Int): String? {
        if (aborted || pos >= data.size) return null
        if (depth > 16) {
            aborted = true
            pos = data.size
            return null
        }
        val initial = data[pos++].toInt() and 0xFF
        val major = initial ushr 5
        val ai = initial and 0x1F
        if (ai == 31) {
            // Indefinite length container (only valid for major types 2..5).
            if (major !in 2..5) {
                aborted = true
                pos = data.size
                return null
            }
            while (!aborted && pos < data.size) {
                if ((data[pos].toInt() and 0xFF) == 0xFF) {
                    pos++
                    return null
                }
                val before = pos
                if (major == 5) {
                    val k = walk(null, depth + 1)
                    if (aborted || pos >= data.size) break
                    walk(k, depth + 1)
                } else {
                    walk(null, depth + 1)
                }
                if (pos <= before) {
                    aborted = true
                    pos = data.size
                    return null
                }
            }
            return null
        }
        val arg = readArg(ai) ?: run {
            aborted = true
            pos = data.size
            return null
        }
        return when (major) {
            0, 1, 7 -> null
            2 -> {
                if (arg < 0L || arg > (data.size - pos).toLong()) {
                    aborted = true
                    pos = data.size
                    return null
                }
                pos += arg.toInt()
                null
            }
            3 -> {
                if (arg < 0L || arg > (data.size - pos).toLong()) {
                    aborted = true
                    pos = data.size
                    return null
                }
                val len = arg.toInt()
                val text = String(data, pos, len, Charsets.UTF_8)
                pos += len
                if (currentKey != null) {
                    out.add(currentKey to text)
                } else {
                    out.add(null to text)
                }
                text
            }
            4 -> {
                val count = arg.coerceAtMost(256L).toInt()
                for (i in 0 until count) {
                    if (aborted || pos >= data.size) break
                    walk(null, depth + 1)
                }
                null
            }
            5 -> {
                val count = arg.coerceAtMost(256L).toInt()
                for (i in 0 until count) {
                    if (aborted || pos >= data.size) break
                    val k = walk(null, depth + 1)
                    if (aborted || pos >= data.size) break
                    walk(k, depth + 1)
                }
                null
            }
            6 -> walk(currentKey, depth + 1)
            else -> null
        }
    }

    runCatching { walk(null, 0) }
    return out
}

internal fun isLoopbackUrl(url: String?): Boolean {
    val host = url?.trim()?.takeIf { it.isNotEmpty() }?.let {
        runCatching { URI.create(it).host }.getOrNull()
    } ?: return false
    val lower = host.lowercase()
    return lower == "127.0.0.1" || lower == "localhost" || lower == "::1" || lower == "[::1]"
}

internal fun resolveEffectiveRouteLabel(
    effectiveUrl: String?,
    routeLabel: String,
    tailcat: TailcatDiagnosticSnapshot?
): String {
    val hasEffective = !effectiveUrl.isNullOrBlank()
    val viaTailcat = hasEffective && isLoopbackUrl(effectiveUrl)
    return when {
        viaTailcat && tailcat?.enabled == true -> "tailcat (${tailcat.path})"
        hasEffective && tailcat?.enabled == true ->
            routeLabel.takeIf { it.isNotBlank() && !it.startsWith("tailcat") } ?: "fallback"
        tailcat?.enabled == true -> "tailcat (${tailcat.path})"
        routeLabel.isNotBlank() -> routeLabel
        else -> "direct"
    }
}

internal fun resolveDiagnosticsTarget(
    preferTailcatRoute: Boolean,
    tailcatEnabled: Boolean,
    fallbackDirect: String?,
    resolvedGatewayUrl: String?,
    liveRouteDescriptor: String,
    homeRouteLabel: String?,
    isTailcatFallbackActive: Boolean,
    recoveredTailcatUrl: String?,
    allowFallbackOnTailcatUnreachable: Boolean
): Pair<String?, String> {
    if (!preferTailcatRoute && !fallbackDirect.isNullOrBlank()) {
        val cleanRoute = homeRouteLabel?.takeUnless { it.startsWith("tailcat") || it == "fallback" } ?: "direct"
        return fallbackDirect to cleanRoute
    }
    if (tailcatEnabled && preferTailcatRoute) {
        if (!recoveredTailcatUrl.isNullOrBlank()) {
            return recoveredTailcatUrl to (liveRouteDescriptor.takeIf { it != "direct" } ?: "tailcat-connecting")
        }
        if (isTailcatFallbackActive) {
            if (allowFallbackOnTailcatUnreachable && !fallbackDirect.isNullOrBlank()) {
                return fallbackDirect to "fallback"
            }
            return null to "tailcat"
        }
        return resolvedGatewayUrl to (liveRouteDescriptor.takeIf { it != "direct" } ?: "tailcat")
    }
    val hint = if (liveRouteDescriptor != "direct") {
        liveRouteDescriptor
    } else {
        homeRouteLabel?.takeUnless { it.startsWith("tailcat") } ?: "direct"
    }
    return resolvedGatewayUrl to hint
}

private fun roundMbps(bytes: Long, elapsedMs: Long): Double {
    val safeMs = max(1L, elapsedMs)
    val mbps = (bytes * 8.0) / (safeMs * 1000.0)
    return round(mbps * 100.0) / 100.0
}

private fun formatExceptionDetail(err: Throwable?): String {
    val msg = err?.message?.trim().orEmpty()
    val label = err?.javaClass?.simpleName ?: "Error"
    return redactDiagnosticsText(if (msg.isNotEmpty()) msg else label).take(180)
}

object MobileNetworkDiagnosticsRunner {

    private fun diagClient(
        baseClient: OkHttpClient,
        timeoutSec: Long = 8L,
        retryOnConnectionFailure: Boolean = true
    ): OkHttpClient =
        baseClient.newBuilder()
            .connectTimeout(timeoutSec, TimeUnit.SECONDS)
            .readTimeout(timeoutSec, TimeUnit.SECONDS)
            .writeTimeout(timeoutSec, TimeUnit.SECONDS)
            .callTimeout(timeoutSec + 4L, TimeUnit.SECONDS)
            .retryOnConnectionFailure(retryOnConnectionFailure)
            .build()

    private fun executeGetWithRetry(
        client: OkHttpClient,
        request: Request,
        maxAttempts: Int = 2,
        retryDelayMs: Long = 200L
    ): Response {
        var lastErr: IOException? = null
        val attempts = max(1, maxAttempts)
        for (attempt in 0 until attempts) {
            try {
                return client.newCall(request).execute()
            } catch (err: IOException) {
                lastErr = err
                if (attempt + 1 < attempts && retryDelayMs > 0L) {
                    try {
                        Thread.sleep(retryDelayMs)
                    } catch (ie: InterruptedException) {
                        Thread.currentThread().interrupt()
                        throw err
                    }
                }
            }
        }
        throw lastErr ?: IOException("Request failed")
    }

    private fun addAuth(builder: Request.Builder, token: String?): Request.Builder {
        if (!token.isNullOrBlank()) {
            builder.header("Authorization", "Bearer $token")
        }
        return builder
    }

    suspend fun runFourCategoryDiagnostics(
        baseClient: OkHttpClient,
        effectiveUrl: String?,
        gatewayUrl: String?,
        fallbackDirectUrl: String?,
        token: String?,
        routeLabel: String,
        liveSseState: StreamConnectionState,
        lastEventId: String?,
        tailcat: TailcatDiagnosticSnapshot?
    ): MobileNetworkDiagnosticsReport = withContext(Dispatchers.IO) {
        val client = diagClient(baseClient, timeoutSec = 8L, retryOnConnectionFailure = true)
        val latencyClient = diagClient(baseClient, timeoutSec = 6L, retryOnConnectionFailure = true)
        val base = effectiveUrl?.trim()?.trimEnd('/')
        var discoveredHostVersion: String? = null
        val probedViaTailcat = !base.isNullOrBlank() && isLoopbackUrl(base)
        val effectiveRouteLabel = resolveEffectiveRouteLabel(base, routeLabel, tailcat)

        if (base.isNullOrBlank()) {
            val missing = DiagnosticCategoryResult(
                ok = false,
                status = null,
                latencyMs = 0L,
                detail = if (tailcat?.enabled == true) {
                    "Tailcat tunnel not ready${tailcat.error?.let { ": ${redactDiagnosticsText(it)}" }.orEmpty()}"
                } else {
                    "No Host URL configured"
                }
            )
            val fallbackProbe = probeFallbackDirectIfNeeded(client, tailcat, fallbackDirectUrl, base)
            return@withContext MobileNetworkDiagnosticsReport(
                ok = false,
                timestampMs = System.currentTimeMillis(),
                gatewayUrl = gatewayUrl,
                effectiveUrl = null,
                routeLabel = effectiveRouteLabel,
                sseState = liveSseState.name,
                lastEventId = lastEventId,
                hostVersion = fallbackProbe?.hostVersion,
                tailcat = tailcat,
                fallbackDirectProbe = fallbackProbe,
                api = missing,
                sse = missing.copy(detail = "Skipped (Host unreachable)"),
                voiceWs = missing.copy(detail = "Skipped (Host unreachable)"),
                latency = LatencyDiagnosticResult(
                    ok = false,
                    latencyMs = 0L,
                    detail = "Host unreachable",
                    samplesMs = emptyList(),
                    minMs = 0L,
                    avgMs = 0L,
                    maxMs = 0L,
                    jitterMs = 0L,
                    route = effectiveRouteLabel
                ),
                probedViaTailcat = false
            )
        }

        // 1. API probe (GET /local/speedtest/ping with retry, fallback GET /health on 404 or transient IO error; check /connect/status on 2xx)
        val apiStart = System.nanoTime()
        var useHealthForLatency = false
        val apiRes: DiagnosticCategoryResult = try {
            val pingReq = addAuth(
                Request.Builder().url("$base/local/speedtest/ping").get(),
                token
            ).build()
            executeGetWithRetry(client, pingReq, maxAttempts = 2).use { resp ->
                val elapsed = max(1L, (System.nanoTime() - apiStart) / 1_000_000L)
                if (resp.isSuccessful) {
                    checkConnectAuthStatus(client, base, token, elapsed, "/local/speedtest/ping")
                } else if (resp.code == 404) {
                    useHealthForLatency = true
                    probeHealthEndpoint(client, base, token, apiStart).also {
                        discoveredHostVersion = it.second
                    }.first
                } else {
                    DiagnosticCategoryResult(
                        ok = false,
                        status = resp.code,
                        latencyMs = elapsed,
                        detail = "HTTP ${resp.code} (/local/speedtest/ping)"
                    )
                }
            }
        } catch (err: Throwable) {
            val healthFallback = runCatching {
                probeHealthEndpoint(client, base, token, apiStart)
            }.getOrNull()
            if (healthFallback != null && healthFallback.first.ok) {
                useHealthForLatency = true
                discoveredHostVersion = healthFallback.second
                healthFallback.first
            } else {
                val elapsed = max(1L, (System.nanoTime() - apiStart) / 1_000_000L)
                DiagnosticCategoryResult(
                    ok = false,
                    status = healthFallback?.first?.status,
                    latencyMs = elapsed,
                    detail = formatExceptionDetail(err)
                )
            }
        }

        // Also fetch Host version once if API succeeded via /local/speedtest/ping.
        if (discoveredHostVersion == null && apiRes.ok) {
            discoveredHostVersion = fetchHostVersion(client, base)
        }

        // Fallback direct URL probe (only when Tailcat is enabled and API failed).
        val fallbackProbe = if (!apiRes.ok) {
            probeFallbackDirectIfNeeded(client, tailcat, fallbackDirectUrl, base)
        } else {
            null
        }
        if (discoveredHostVersion == null && fallbackProbe?.ok == true) {
            discoveredHostVersion = fallbackProbe.hostVersion
        }

        // 2. SSE probe
        val sseStart = System.nanoTime()
        val sseRes: DiagnosticCategoryResult = try {
            val sseReq = addAuth(
                Request.Builder()
                    .url("$base/events")
                    .header("Accept", "text/event-stream")
                    .get(),
                token
            ).build()
            client.newCall(sseReq).execute().use { resp ->
                val elapsed = max(1L, (System.nanoTime() - sseStart) / 1_000_000L)
                val ct = resp.header("Content-Type").orEmpty().lowercase()
                val ok = resp.isSuccessful && ct.contains("text/event-stream")
                DiagnosticCategoryResult(
                    ok = ok,
                    status = resp.code,
                    latencyMs = elapsed,
                    detail = if (ok) {
                        "SSE stream reachable (HTTP ${resp.code}, live=${liveSseState.name})"
                    } else {
                        "SSE HTTP ${resp.code} (content-type=${ct.ifBlank { "none" }})"
                    }
                )
            }
        } catch (err: Throwable) {
            val elapsed = max(1L, (System.nanoTime() - sseStart) / 1_000_000L)
            val liveOpen = liveSseState == StreamConnectionState.CONNECTED
            DiagnosticCategoryResult(
                ok = liveOpen,
                status = null,
                latencyMs = elapsed,
                detail = if (liveOpen) {
                    "Active SSE stream open (${liveSseState.name})"
                } else {
                    formatExceptionDetail(err)
                }
            )
        }

        // 3. Voice WS readiness probe
        val voiceStart = System.nanoTime()
        val voiceRes: DiagnosticCategoryResult = try {
            val voiceReq = addAuth(
                Request.Builder().url("$base/local/voice/status").get(),
                token
            ).build()
            client.newCall(voiceReq).execute().use { resp ->
                val elapsed = max(1L, (System.nanoTime() - voiceStart) / 1_000_000L)
                val body = resp.body?.string().orEmpty()
                if (resp.isSuccessful) {
                    val obj = runCatching { DIAG_JSON.parseToJsonElement(body) as? JsonObject }.getOrNull()
                    val available = obj?.get("available")?.jsonPrimitive?.booleanOrNull
                        ?: obj?.get("configured")?.jsonPrimitive?.booleanOrNull
                        ?: obj?.get("enabled")?.jsonPrimitive?.booleanOrNull
                        ?: obj?.get("ok")?.jsonPrimitive?.booleanOrNull
                        ?: true
                    DiagnosticCategoryResult(
                        ok = available,
                        status = resp.code,
                        latencyMs = elapsed,
                        detail = if (available) {
                            "Voice ready (HTTP ${resp.code})"
                        } else {
                            "Voice not configured on Host"
                        }
                    )
                } else {
                    DiagnosticCategoryResult(
                        ok = false,
                        status = resp.code,
                        latencyMs = elapsed,
                        detail = "Voice endpoint HTTP ${resp.code}"
                    )
                }
            }
        } catch (err: Throwable) {
            val elapsed = max(1L, (System.nanoTime() - voiceStart) / 1_000_000L)
            DiagnosticCategoryResult(
                ok = false,
                status = null,
                latencyMs = elapsed,
                detail = formatExceptionDetail(err)
            )
        }

        // 4. Latency multi-sample probe (3 sequential pings)
        val latencyPath = if (useHealthForLatency) "/health" else "/local/speedtest/ping"
        val samples = mutableListOf<Long>()
        repeat(3) {
            val s = System.nanoTime()
            runCatching {
                val req = addAuth(
                    Request.Builder().url("$base$latencyPath").get(),
                    if (latencyPath == "/health") null else token
                ).build()
                latencyClient.newCall(req).execute().use { resp ->
                    if (resp.code in 200..499) {
                        samples.add(max(1L, (System.nanoTime() - s) / 1_000_000L))
                    }
                }
            }
        }
        val minMs = samples.minOrNull() ?: 0L
        val maxMs = samples.maxOrNull() ?: 0L
        val avgMs = if (samples.isNotEmpty()) round(samples.average()).toLong() else 0L
        val jitterMs = if (samples.size > 1) maxMs - minMs else 0L
        val latencyRes = LatencyDiagnosticResult(
            ok = samples.isNotEmpty(),
            latencyMs = avgMs,
            detail = if (samples.isNotEmpty()) {
                "$effectiveRouteLabel · avg ${avgMs}ms (min ${minMs}ms, max ${maxMs}ms, jitter ${jitterMs}ms)"
            } else {
                "All latency ping probes failed"
            },
            samplesMs = samples,
            minMs = minMs,
            avgMs = avgMs,
            maxMs = maxMs,
            jitterMs = jitterMs,
            route = effectiveRouteLabel
        )

        MobileNetworkDiagnosticsReport(
            ok = apiRes.ok && sseRes.ok && latencyRes.ok,
            timestampMs = System.currentTimeMillis(),
            gatewayUrl = gatewayUrl,
            effectiveUrl = base,
            routeLabel = effectiveRouteLabel,
            sseState = liveSseState.name,
            lastEventId = lastEventId,
            hostVersion = discoveredHostVersion,
            tailcat = tailcat,
            fallbackDirectProbe = fallbackProbe,
            api = apiRes,
            sse = sseRes,
            voiceWs = voiceRes,
            latency = latencyRes,
            probedViaTailcat = probedViaTailcat
        )
    }

    suspend fun runSpeedtest(
        baseClient: OkHttpClient,
        effectiveUrl: String?,
        token: String?,
        routeLabel: String? = null,
        tailcat: TailcatDiagnosticSnapshot? = null
    ): SpeedtestReport = withContext(Dispatchers.IO) {
        val base = effectiveUrl?.trim()?.trimEnd('/')
        val resolvedRoute = routeLabel?.let { resolveEffectiveRouteLabel(base, it, tailcat) }
        if (base.isNullOrBlank()) {
            return@withContext SpeedtestReport(
                ok = false,
                rttMs = 0L,
                downloadMbps = null,
                uploadMbps = null,
                error = "No reachable Host URL",
                route = resolvedRoute
            )
        }
        val pingClient = diagClient(baseClient, timeoutSec = 4L)
        val xferClient = diagClient(baseClient, timeoutSec = 15L)

        // Ping median (3 samples)
        val samples = mutableListOf<Long>()
        var lastError: String? = null
        var pingPath = "/local/speedtest/ping"
        for (i in 0 until 3) {
            val s = System.nanoTime()
            try {
                val req = addAuth(
                    Request.Builder().url("$base$pingPath").get(),
                    if (pingPath == "/health") null else token
                ).build()
                pingClient.newCall(req).execute().use { resp ->
                    if (resp.code == 404 && pingPath != "/health") {
                        pingPath = "/health"
                        val hReq = Request.Builder().url("$base/health").get().build()
                        pingClient.newCall(hReq).execute().use { hResp ->
                            if (hResp.isSuccessful) {
                                samples.add(max(1L, (System.nanoTime() - s) / 1_000_000L))
                            } else {
                                lastError = "HTTP ${hResp.code}"
                            }
                        }
                    } else if (resp.isSuccessful) {
                        samples.add(max(1L, (System.nanoTime() - s) / 1_000_000L))
                    } else {
                        lastError = "HTTP ${resp.code}"
                    }
                }
            } catch (err: Throwable) {
                lastError = formatExceptionDetail(err)
            }
        }
        if (samples.isEmpty()) {
            return@withContext SpeedtestReport(
                ok = false,
                rttMs = 0L,
                downloadMbps = null,
                uploadMbps = null,
                error = lastError ?: "Ping failed",
                route = resolvedRoute
            )
        }
        val sorted = samples.sorted()
        val medianRtt = sorted[sorted.size / 2]

        // Download (512 KiB -> 2 MiB ramp so TCP slow-start does not underreport high-BDP paths)
        var downloadMbps: Double? = null
        for (dlTargetBytes in intArrayOf(512 * 1024, 2 * 1024 * 1024)) {
            val shouldStop = runCatching {
                val dlStart = System.nanoTime()
                val dlReq = addAuth(
                    Request.Builder().url("$base/local/speedtest/download?bytes=$dlTargetBytes").get(),
                    token
                ).build()
                xferClient.newCall(dlReq).execute().use { resp ->
                    if (!resp.isSuccessful) return@use true
                    val bytes = resp.body?.byteStream()?.use { input ->
                        val buf = ByteArray(32 * 1024)
                        var total = 0L
                        while (true) {
                            val r = input.read(buf)
                            if (r <= 0) break
                            total += r
                        }
                        total
                    } ?: 0L
                    val elapsedMs = max(1L, (System.nanoTime() - dlStart) / 1_000_000L)
                    if (bytes > 0L) {
                        downloadMbps = roundMbps(bytes, elapsedMs)
                    }
                    elapsedMs >= 1_200L || bytes < dlTargetBytes
                }
            }.getOrDefault(true)
            if (shouldStop) break
        }

        // Upload (256 KiB -> 1 MiB ramp)
        var uploadMbps: Double? = null
        for (ulSize in intArrayOf(256 * 1024, 1024 * 1024)) {
            val shouldStop = runCatching {
                val payload = ByteArray(ulSize) { 0x5A }
                val ulStart = System.nanoTime()
                val ulReq = addAuth(
                    Request.Builder()
                        .url("$base/local/speedtest/upload")
                        .post(payload.toRequestBody(OCTET_STREAM_TYPE)),
                    token
                ).build()
                xferClient.newCall(ulReq).execute().use { resp ->
                    if (!resp.isSuccessful) return@use true
                    val elapsedMs = max(1L, (System.nanoTime() - ulStart) / 1_000_000L)
                    uploadMbps = roundMbps(ulSize.toLong(), elapsedMs)
                    elapsedMs >= 1_200L
                }
            }.getOrDefault(true)
            if (shouldStop) break
        }

        SpeedtestReport(
            ok = true,
            rttMs = medianRtt,
            downloadMbps = downloadMbps,
            uploadMbps = uploadMbps,
            error = null,
            route = resolvedRoute
        )
    }

    private fun checkConnectAuthStatus(
        client: OkHttpClient,
        base: String,
        token: String?,
        pingLatencyMs: Long,
        pingEndpoint: String
    ): DiagnosticCategoryResult {
        if (token.isNullOrBlank()) {
            return DiagnosticCategoryResult(
                ok = true,
                status = 200,
                latencyMs = pingLatencyMs,
                detail = "HTTP 200 ($pingEndpoint)"
            )
        }
        return try {
            val statusReq = addAuth(Request.Builder().url("$base/connect/status").get(), token).build()
            client.newCall(statusReq).execute().use { resp ->
                when (resp.code) {
                    401, 403 -> DiagnosticCategoryResult(
                        ok = false,
                        status = resp.code,
                        latencyMs = pingLatencyMs,
                        detail = "Auth rejected (HTTP ${resp.code} on /connect/status)"
                    )
                    in 200..299 -> DiagnosticCategoryResult(
                        ok = true,
                        status = resp.code,
                        latencyMs = pingLatencyMs,
                        detail = "HTTP 200 ($pingEndpoint · auth OK)"
                    )
                    else -> DiagnosticCategoryResult(
                        ok = true,
                        status = 200,
                        latencyMs = pingLatencyMs,
                        detail = "HTTP 200 ($pingEndpoint)"
                    )
                }
            }
        } catch (_: Throwable) {
            DiagnosticCategoryResult(
                ok = true,
                status = 200,
                latencyMs = pingLatencyMs,
                detail = "HTTP 200 ($pingEndpoint)"
            )
        }
    }

    private fun probeHealthEndpoint(
        client: OkHttpClient,
        base: String,
        token: String?,
        startNs: Long
    ): Pair<DiagnosticCategoryResult, String?> {
        val hReq = Request.Builder().url("$base/health").get().build()
        return executeGetWithRetry(client, hReq, maxAttempts = 2).use { resp ->
            val elapsed = max(1L, (System.nanoTime() - startNs) / 1_000_000L)
            val body = resp.body?.string().orEmpty()
            val version = parseHostVersionFromHealth(body)
            val result = if (resp.isSuccessful) {
                checkConnectAuthStatus(client, base, token, elapsed, "/health")
            } else {
                DiagnosticCategoryResult(
                    ok = false,
                    status = resp.code,
                    latencyMs = elapsed,
                    detail = "HTTP ${resp.code} (/health)"
                )
            }
            result to version
        }
    }

    private fun fetchHostVersion(client: OkHttpClient, base: String): String? = runCatching {
        val req = Request.Builder().url("$base/health").get().build()
        executeGetWithRetry(client, req, maxAttempts = 2).use { resp ->
            if (!resp.isSuccessful) return@runCatching null
            parseHostVersionFromHealth(resp.body?.string().orEmpty())
        }
    }.getOrNull()

    private fun parseHostVersionFromHealth(body: String): String? {
        val obj = runCatching { DIAG_JSON.parseToJsonElement(body) as? JsonObject }.getOrNull() ?: return null
        return obj["fullVersion"]?.jsonPrimitive?.content?.takeIf { it.isNotBlank() }
            ?: obj["version"]?.jsonPrimitive?.content?.takeIf { it.isNotBlank() }
    }

    private fun probeFallbackDirectIfNeeded(
        client: OkHttpClient,
        tailcat: TailcatDiagnosticSnapshot?,
        fallbackDirectUrl: String?,
        currentEffectiveUrl: String?
    ): FallbackProbeResult? {
        if (tailcat?.enabled != true) return null
        val direct = fallbackDirectUrl?.trim()?.trimEnd('/')?.takeIf {
            it.startsWith("http://", ignoreCase = true) || it.startsWith("https://", ignoreCase = true)
        } ?: return null
        if (!currentEffectiveUrl.isNullOrBlank() && direct.equals(currentEffectiveUrl.trimEnd('/'), ignoreCase = true)) {
            return null
        }
        val start = System.nanoTime()
        return try {
            val req = Request.Builder().url("$direct/health").get().build()
            executeGetWithRetry(client, req, maxAttempts = 2).use { resp ->
                val elapsed = max(1L, (System.nanoTime() - start) / 1_000_000L)
                val body = resp.body?.string().orEmpty()
                FallbackProbeResult(
                    url = direct,
                    ok = resp.isSuccessful,
                    status = resp.code,
                    latencyMs = elapsed,
                    detail = if (resp.isSuccessful) "HTTP ${resp.code} (/health)" else "HTTP ${resp.code}",
                    hostVersion = if (resp.isSuccessful) parseHostVersionFromHealth(body) else null
                )
            }
        } catch (err: Throwable) {
            val elapsed = max(1L, (System.nanoTime() - start) / 1_000_000L)
            FallbackProbeResult(
                url = direct,
                ok = false,
                status = null,
                latencyMs = elapsed,
                detail = formatExceptionDetail(err)
            )
        }
    }

    fun formatReportText(
        report: MobileNetworkDiagnosticsReport,
        speedtest: SpeedtestReport?,
        appVersion: String,
        isZh: Boolean
    ): String {
        val sb = StringBuilder()
        sb.appendLine("RokBot Android Diagnostics (v$appVersion)")
        sb.appendLine("Time: ${java.time.Instant.ofEpochMilli(report.timestampMs)}")
        sb.appendLine("Overall: ${if (report.ok) "OK" else "FAIL"}")
        val displayGateway = report.gatewayUrl?.let { redactDiagnosticsText(it) } ?: "—"
        sb.appendLine("Host: $displayGateway")
        sb.appendLine("Route: ${report.routeLabel}")
        sb.appendLine("SSE State: ${report.sseState} (Last-Event-ID: ${report.lastEventId ?: "—"})")
        if (!report.hostVersion.isNullOrBlank()) {
            sb.appendLine("Host Version: ${report.hostVersion}")
        }
        report.tailcat?.let { tc ->
            sb.appendLine("Tailcat: enabled=${tc.enabled}, state=${tc.state}, listening=${tc.listening}, path=${tc.path}" +
                (tc.relayHint?.let { ", relay=$it" }.orEmpty()) +
                (tc.error?.takeIf { it.isNotBlank() }?.let { ", error=${redactDiagnosticsText(it)}" }.orEmpty()))
        }
        sb.appendLine()
        sb.appendLine("[4-Category Probes]")
        sb.appendLine("- API: ${if (report.api.ok) "OK" else "FAIL"} (${report.api.latencyMs}ms) ${redactDiagnosticsText(report.api.detail)}")
        sb.appendLine("- SSE: ${if (report.sse.ok) "OK" else "FAIL"} (${report.sse.latencyMs}ms) ${redactDiagnosticsText(report.sse.detail)}")
        sb.appendLine("- Voice WS: ${if (report.voiceWs.ok) "OK" else "FAIL"} (${report.voiceWs.latencyMs}ms) ${redactDiagnosticsText(report.voiceWs.detail)}")
        sb.appendLine("- Latency: ${if (report.latency.ok) "OK" else "FAIL"} (${report.latency.latencyMs}ms) ${redactDiagnosticsText(report.latency.detail)}")
        report.fallbackDirectProbe?.let { fb ->
            sb.appendLine()
            val label = if (isZh) "Direct Fallback Probe" else "Direct Fallback Probe"
            sb.appendLine("[$label]")
            sb.appendLine("- ${fb.url}: ${if (fb.ok) "OK" else "FAIL"} (${fb.latencyMs}ms) ${redactDiagnosticsText(fb.detail)}")
        }
        speedtest?.let { st ->
            sb.appendLine()
            sb.appendLine("[Speedtest]")
            st.route?.takeIf { it.isNotBlank() }?.let { sb.appendLine("- Route: $it") }
            if (st.ok) {
                sb.appendLine("- Ping: ${st.rttMs} ms")
                sb.appendLine("- Download: ${st.downloadMbps?.let { "$it Mbps" } ?: "—"}")
                sb.appendLine("- Upload: ${st.uploadMbps?.let { "$it Mbps" } ?: "—"}")
            } else {
                sb.appendLine("- Failed: ${redactDiagnosticsText(st.error ?: "unknown")}")
            }
        }
        return redactDiagnosticsText(sb.toString().trimEnd())
    }
}
