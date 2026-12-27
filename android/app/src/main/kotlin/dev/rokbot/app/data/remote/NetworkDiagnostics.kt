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
import java.io.IOException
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
    val detail: String
)

data class SpeedtestReport(
    val ok: Boolean,
    val rttMs: Long,
    val downloadMbps: Double?,
    val uploadMbps: Double?,
    val error: String? = null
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
    val latency: LatencyDiagnosticResult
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

    // Extract printable ASCII runs (length >= 7) to locate DERP relay host/IP strings.
    val runs = mutableListOf<String>()
    val sb = StringBuilder()
    for (b in decoded) {
        val c = b.toInt() and 0xFF
        if (c in 0x20..0x7E) {
            sb.append(c.toChar())
        } else {
            if (sb.length >= 7) runs.add(sb.toString())
            sb.setLength(0)
        }
    }
    if (sb.length >= 7) runs.add(sb.toString())

    for (run in runs) {
        val ipMatch = IPV4_REGEX.find(run)?.groupValues?.getOrNull(1)
        if (ipMatch != null) return ipMatch
    }
    for (run in runs) {
        val hostMatch = HOSTNAME_REGEX.findAll(run)
            .map { it.value }
            .firstOrNull { host ->
                val lower = host.lowercase()
                !lower.endsWith(".local") && host.any { it.isLetter() }
            }
        if (hostMatch != null) return hostMatch
    }
    return null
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

    private fun diagClient(baseClient: OkHttpClient, timeoutSec: Long = 5L): OkHttpClient =
        baseClient.newBuilder()
            .connectTimeout(timeoutSec, TimeUnit.SECONDS)
            .readTimeout(timeoutSec, TimeUnit.SECONDS)
            .writeTimeout(timeoutSec, TimeUnit.SECONDS)
            .callTimeout(timeoutSec + 1L, TimeUnit.SECONDS)
            .retryOnConnectionFailure(false)
            .build()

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
        val client = diagClient(baseClient, timeoutSec = 5L)
        val latencyClient = diagClient(baseClient, timeoutSec = 4L)
        val base = effectiveUrl?.trim()?.trimEnd('/')
        var discoveredHostVersion: String? = null
        val effectiveRouteLabel = when {
            tailcat?.enabled == true -> "tailcat (${tailcat.path})"
            routeLabel.isNotBlank() -> routeLabel
            else -> "direct"
        }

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
                hostVersion = null,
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
                )
            )
        }

        // 1. API probe (GET /local/speedtest/ping, fallback GET /health on 404; check /connect/status on 2xx)
        val apiStart = System.nanoTime()
        var useHealthForLatency = false
        val apiRes: DiagnosticCategoryResult = try {
            val pingReq = addAuth(
                Request.Builder().url("$base/local/speedtest/ping").get(),
                token
            ).build()
            client.newCall(pingReq).execute().use { resp ->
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
            val elapsed = max(1L, (System.nanoTime() - apiStart) / 1_000_000L)
            DiagnosticCategoryResult(
                ok = false,
                status = null,
                latencyMs = elapsed,
                detail = formatExceptionDetail(err)
            )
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
            latency = latencyRes
        )
    }

    suspend fun runSpeedtest(
        baseClient: OkHttpClient,
        effectiveUrl: String?,
        token: String?
    ): SpeedtestReport = withContext(Dispatchers.IO) {
        val base = effectiveUrl?.trim()?.trimEnd('/')
        if (base.isNullOrBlank()) {
            return@withContext SpeedtestReport(
                ok = false,
                rttMs = 0L,
                downloadMbps = null,
                uploadMbps = null,
                error = "No reachable Host URL"
            )
        }
        val pingClient = diagClient(baseClient, timeoutSec = 4L)
        val xferClient = diagClient(baseClient, timeoutSec = 8L)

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
                error = lastError ?: "Ping failed"
            )
        }
        val sorted = samples.sorted()
        val medianRtt = sorted[sorted.size / 2]

        // Download (512 KiB)
        var downloadMbps: Double? = null
        val dlTargetBytes = 512 * 1024
        runCatching {
            val dlStart = System.nanoTime()
            val dlReq = addAuth(
                Request.Builder().url("$base/local/speedtest/download?bytes=$dlTargetBytes").get(),
                token
            ).build()
            xferClient.newCall(dlReq).execute().use { resp ->
                if (resp.isSuccessful) {
                    val bytes = resp.body?.bytes()?.size?.toLong() ?: 0L
                    val elapsedMs = max(1L, (System.nanoTime() - dlStart) / 1_000_000L)
                    if (bytes > 0L) {
                        downloadMbps = roundMbps(bytes, elapsedMs)
                    }
                }
            }
        }

        // Upload (256 KiB)
        var uploadMbps: Double? = null
        val ulSize = 256 * 1024
        runCatching {
            val payload = ByteArray(ulSize) { 0x5A }
            val ulStart = System.nanoTime()
            val ulReq = addAuth(
                Request.Builder()
                    .url("$base/local/speedtest/upload")
                    .post(payload.toRequestBody(OCTET_STREAM_TYPE)),
                token
            ).build()
            xferClient.newCall(ulReq).execute().use { resp ->
                if (resp.isSuccessful) {
                    val elapsedMs = max(1L, (System.nanoTime() - ulStart) / 1_000_000L)
                    uploadMbps = roundMbps(ulSize.toLong(), elapsedMs)
                }
            }
        }

        SpeedtestReport(
            ok = true,
            rttMs = medianRtt,
            downloadMbps = downloadMbps,
            uploadMbps = uploadMbps,
            error = null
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
        return client.newCall(hReq).execute().use { resp ->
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
        client.newCall(req).execute().use { resp ->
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
            client.newCall(req).execute().use { resp ->
                val elapsed = max(1L, (System.nanoTime() - start) / 1_000_000L)
                FallbackProbeResult(
                    url = direct,
                    ok = resp.isSuccessful,
                    status = resp.code,
                    latencyMs = elapsed,
                    detail = if (resp.isSuccessful) "HTTP ${resp.code} (/health)" else "HTTP ${resp.code}"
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
