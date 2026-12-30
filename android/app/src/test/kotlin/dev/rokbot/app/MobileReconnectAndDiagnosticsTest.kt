package dev.rokbot.app

import dev.rokbot.app.data.remote.HostHttpException
import dev.rokbot.app.data.remote.MobileNetworkDiagnosticsRunner
import dev.rokbot.app.data.remote.StreamConnectionState
import dev.rokbot.app.data.remote.TailcatDiagnosticSnapshot
import dev.rokbot.app.data.remote.extractTailcatRelayHint
import dev.rokbot.app.data.remote.isLoopbackUrl
import dev.rokbot.app.data.remote.redactDiagnosticsText
import dev.rokbot.app.data.remote.resolveDiagnosticsTarget
import dev.rokbot.app.data.remote.resolveEffectiveRouteLabel
import dev.rokbot.app.data.repo.humanizeReconnectFailure
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import javax.net.ssl.SSLException

class MobileReconnectAndDiagnosticsTest {

    @Test
    fun `humanizeReconnectFailure maps common errors cleanly`() {
        assertTrue(
            humanizeReconnectFailure(HostHttpException(401, "unauthorized"), false, null, true)
                .contains("凭证")
        )
        assertTrue(
            humanizeReconnectFailure(HostHttpException(502, "bad gateway"), false, null, false)
                .contains("502")
        )
        assertTrue(
            humanizeReconnectFailure(SocketTimeoutException("timeout"), true, false, true)
                .contains("Tailcat")
        )
        assertTrue(
            humanizeReconnectFailure(SocketTimeoutException("timeout"), false, null, false)
                .contains("timed out")
        )
        assertTrue(
            humanizeReconnectFailure(UnknownHostException("bad.host"), false, null, true)
                .contains("域名")
        )
        assertTrue(
            humanizeReconnectFailure(ConnectException("refused"), false, null, false)
                .contains("refused")
        )
        assertTrue(
            humanizeReconnectFailure(SSLException("cert invalid"), false, null, true)
                .contains("TLS")
        )
    }

    @Test
    fun `extractTailcatRelayHint decodes real tailcat link safely without leaking secrets`() {
        val link = "tailcat://connect/tcpGFwWCD1Ir3MAO9EnZu0FrbwBBfOg-HaRKoAxec6mDxAmgtacGFrWCBsuCMLhhUvqaQqk5y4KItejNkgKL71npvre1xUru_gAGFxWCBd9GkQUpWMa4VxoxPL6imAQhpJfK2evcE6OmP6PkFPamFygaFhToGiYWhuMTE4LjE3OC4yNTQuNDVhZBlGoA?port=8000"
        assertEquals("118.178.254.45", extractTailcatRelayHint(link))
        // Synthetic CBOR wireConnInfo fixture with dummy 32-byte key fields and HostName "tc304a.ipn.dev"
        val hostBytes = "tc304a.ipn.dev".toByteArray(Charsets.UTF_8)
        val cbor = java.io.ByteArrayOutputStream().apply {
            write(0xa4) // map(4)
            write(byteArrayOf(0x61, 'p'.code.toByte(), 0x58, 0x20)); write(ByteArray(32) { 0x11 })
            write(byteArrayOf(0x61, 'k'.code.toByte(), 0x58, 0x20)); write(ByteArray(32) { 0x22 })
            write(byteArrayOf(0x61, 'q'.code.toByte(), 0x58, 0x20)); write(ByteArray(32) { 0x33 })
            write(byteArrayOf(0x61, 'r'.code.toByte(), 0x81.toByte(), 0xa1.toByte(), 0x61, 'N'.code.toByte(), 0x81.toByte(), 0xa2.toByte()))
            write(byteArrayOf(0x61, 'h'.code.toByte(), (0x60 + hostBytes.size).toByte())); write(hostBytes)
            write(byteArrayOf(0x61, 'd'.code.toByte(), 0x19, 0x01, 0xbb.toByte()))
        }.toByteArray()
        val syntheticToken = "tc" + java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(cbor)
        assertEquals("tc304a.ipn.dev", extractTailcatRelayHint("tailcat://connect/$syntheticToken?port=8000"))
        assertNull(extractTailcatRelayHint("https://prokbot.cosfoc.com"))
        assertNull(extractTailcatRelayHint(null))
    }

    @Test
    fun `redactDiagnosticsText strips bearer tokens keys and long blobs`() {
        val secretBlob = "a".repeat(60)
        val raw = "Authorization: Bearer superSecretToken123 privkey:88ceeaa16268ff097d token=xyz987 $secretBlob"
        val redacted = redactDiagnosticsText(raw)
        assertFalse(redacted.contains("superSecretToken123"))
        assertFalse(redacted.contains("88ceeaa16268ff097d"))
        assertFalse(redacted.contains("xyz987"))
        assertFalse(redacted.contains(secretBlob))
        assertTrue(redacted.contains("<redacted>"))
    }

    @Test
    fun `runFourCategoryDiagnostics and speedtest succeed against mock host`() = runBlocking {
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                return when (path) {
                    "/local/speedtest/ping" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody("""{"ok":true,"at":1}""")
                    "/connect/status" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody("""{"connected":true}""")
                    "/health" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody("""{"ok":true,"version":"0.1.24","fullVersion":"0.1.24-native"}""")
                    "/events" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "text/event-stream")
                        .setBody(":ok\n\n")
                    "/local/voice/status" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody("""{"available":true}""")
                    "/local/speedtest/download" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/octet-stream")
                        .setBody(Buffer().write(ByteArray(1024) { 0x42 }))
                    "/local/speedtest/upload" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody("""{"bytes":${request.bodySize},"ms":2}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start()
        try {
            val base = server.url("/").toString().trimEnd('/')
            val client = OkHttpClient()
            val report = MobileNetworkDiagnosticsRunner.runFourCategoryDiagnostics(
                baseClient = client,
                effectiveUrl = base,
                gatewayUrl = base,
                fallbackDirectUrl = null,
                token = "tok-secret-value-12345",
                routeLabel = "direct",
                liveSseState = StreamConnectionState.CONNECTED,
                lastEventId = "ev-42",
                tailcat = null
            )
            assertTrue(report.ok)
            assertTrue(report.api.ok)
            assertTrue(report.sse.ok)
            assertTrue(report.voiceWs.ok)
            assertTrue(report.latency.ok)
            assertEquals(3, report.latency.samplesMs.size)
            assertEquals("0.1.24-native", report.hostVersion)

            val st = MobileNetworkDiagnosticsRunner.runSpeedtest(client, base, "tok-secret-value-12345")
            assertTrue(st.ok)
            assertNotNull(st.downloadMbps)
            assertNotNull(st.uploadMbps)

            val text = MobileNetworkDiagnosticsRunner.formatReportText(report, st, "1.26.0", true)
            assertTrue(text.contains("API: OK"))
            assertTrue(text.contains("SSE: OK"))
            assertTrue(text.contains("Voice WS: OK"))
            assertTrue(text.contains("Latency: OK"))
            assertFalse(text.contains("tok-secret-value-12345"))
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `legacy host 404 ping falls back to health and reports fallback direct probe when tailcat fails`() = runBlocking {
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                return when (path) {
                    "/health" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody("""{"ok":true,"version":"0.1.10"}""")
                    "/connect/status" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody("""{"connected":true}""")
                    "/events" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "text/event-stream")
                        .setBody(":ok\n\n")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start()
        try {
            val base = server.url("/").toString().trimEnd('/')
            val client = OkHttpClient()
            val legacyReport = MobileNetworkDiagnosticsRunner.runFourCategoryDiagnostics(
                baseClient = client,
                effectiveUrl = base,
                gatewayUrl = base,
                fallbackDirectUrl = null,
                token = "tok",
                routeLabel = "direct",
                liveSseState = StreamConnectionState.CONNECTED,
                lastEventId = null,
                tailcat = null
            )
            assertTrue(legacyReport.api.ok)
            assertEquals("0.1.10", legacyReport.hostVersion)
            assertFalse(legacyReport.voiceWs.ok)
            assertTrue(legacyReport.latency.ok)

            // Tailcat unreachable with healthy direct fallback URL
            val fallbackReport = MobileNetworkDiagnosticsRunner.runFourCategoryDiagnostics(
                baseClient = client,
                effectiveUrl = null,
                gatewayUrl = base,
                fallbackDirectUrl = base,
                token = "tok",
                routeLabel = "tailcat",
                liveSseState = StreamConnectionState.DISCONNECTED,
                lastEventId = null,
                tailcat = TailcatDiagnosticSnapshot(
                    enabled = true,
                    state = "connecting",
                    listening = false,
                    path = "unknown",
                    error = "relay timeout",
                    relayHint = "118.178.254.45"
                )
            )
            assertFalse(fallbackReport.ok)
            assertFalse(fallbackReport.api.ok)
            assertNotNull(fallbackReport.fallbackDirectProbe)
            assertTrue(fallbackReport.fallbackDirectProbe!!.ok)
            val txt = MobileNetworkDiagnosticsRunner.formatReportText(fallbackReport, null, "1.26.0", true)
            assertTrue(txt.contains("118.178.254.45"))
            assertTrue(txt.contains("Direct Fallback Probe"))
            assertEquals("0.1.10", fallbackReport.hostVersion)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `public fallback url is not mislabeled as tailcat relay and recovers hostVersion`() = runBlocking {
        val publicServer = MockWebServer()
        publicServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                return when (path) {
                    "/local/speedtest/ping" -> MockResponse().setResponseCode(200).setBody("""{"ok":true}""")
                    "/connect/status" -> MockResponse().setResponseCode(200).setBody("""{"connected":true}""")
                    "/health" -> MockResponse().setResponseCode(200).setBody("""{"ok":true,"version":"0.3.9"}""")
                    "/events" -> MockResponse().setResponseCode(200).addHeader("Content-Type", "text/event-stream").setBody(":ok\n\n")
                    "/local/voice/status" -> MockResponse().setResponseCode(200).setBody("""{"available":true}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        publicServer.start()
        try {
            val publicBase = publicServer.url("/").toString().trimEnd('/')
            assertFalse(isLoopbackUrl("https://prokbot.cosfoc.com"))
            assertTrue(isLoopbackUrl("http://127.0.0.1:45678"))
            assertTrue(isLoopbackUrl(publicBase))

            val tc = TailcatDiagnosticSnapshot(
                enabled = true,
                state = "ready",
                listening = true,
                path = "relay",
                error = null,
                relayHint = "172.238.7.124"
            )
            assertEquals("fallback", resolveEffectiveRouteLabel("https://prokbot.cosfoc.com", "fallback", tc))
            assertEquals("direct", resolveEffectiveRouteLabel("https://prokbot.cosfoc.com", "direct", tc))
            assertEquals("tailcat (relay)", resolveEffectiveRouteLabel("http://127.0.0.1:45678", "tailcat-relay", tc))

            val report = MobileNetworkDiagnosticsRunner.runFourCategoryDiagnostics(
                baseClient = OkHttpClient(),
                effectiveUrl = publicBase,
                gatewayUrl = "https://prokbot.cosfoc.com",
                fallbackDirectUrl = "https://prokbot.cosfoc.com",
                token = "tok",
                routeLabel = "fallback",
                liveSseState = StreamConnectionState.CONNECTED,
                lastEventId = "ev-1",
                tailcat = tc
            )
            assertTrue(report.ok)
            assertTrue(report.probedViaTailcat)
            assertEquals("tailcat (relay)", report.routeLabel)
            assertEquals("0.3.9", report.hostVersion)
        } finally {
            publicServer.shutdown()
        }
    }

    @Test
    fun `transient stream drop on first speedtest ping retries and succeeds`() = runBlocking {
        var pingCallsBeforeAuth = 0
        var authStatusCalled = false
        val tunnelServer = MockWebServer()
        tunnelServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                return when (path) {
                    "/local/speedtest/ping" -> {
                        if (!authStatusCalled) pingCallsBeforeAuth++
                        if (!authStatusCalled && pingCallsBeforeAuth == 1) {
                            MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
                        } else {
                            MockResponse().setResponseCode(200).setBody("""{"ok":true}""")
                        }
                    }
                    "/connect/status" -> {
                        authStatusCalled = true
                        MockResponse().setResponseCode(200).setBody("""{"connected":true}""")
                    }
                    "/health" -> MockResponse().setResponseCode(200).setBody("""{"ok":true,"version":"0.3.9"}""")
                    "/events" -> MockResponse().setResponseCode(200).addHeader("Content-Type", "text/event-stream").setBody(":ok\n\n")
                    "/local/voice/status" -> MockResponse().setResponseCode(200).setBody("""{"available":true}""")
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        tunnelServer.start()
        try {
            val base = tunnelServer.url("/").toString().trimEnd('/')
            val report = MobileNetworkDiagnosticsRunner.runFourCategoryDiagnostics(
                baseClient = OkHttpClient(),
                effectiveUrl = base,
                gatewayUrl = "https://prokbot.cosfoc.com",
                fallbackDirectUrl = "https://prokbot.cosfoc.com",
                token = "tok",
                routeLabel = "tailcat-relay",
                liveSseState = StreamConnectionState.CONNECTED,
                lastEventId = "ev-99",
                tailcat = TailcatDiagnosticSnapshot(
                    enabled = true,
                    state = "ready",
                    listening = true,
                    path = "relay",
                    error = null,
                    relayHint = "172.238.7.124"
                )
            )
            assertTrue(report.ok)
            assertTrue(report.probedViaTailcat)
            assertEquals("tailcat (relay)", report.routeLabel)
            assertEquals("0.3.9", report.hostVersion)
            assertTrue(authStatusCalled)
            assertEquals(2, pingCallsBeforeAuth)
        } finally {
            tunnelServer.shutdown()
        }
    }

    @Test
    fun `extractTailcatRelayHint terminates on deeply nested indefinite-length CBOR`() {
        val cbor = ByteArray(24) { idx -> if (idx < 20) 0xBF.toByte() else 0x01.toByte() }
        val token = "tc" + java.util.Base64.getUrlEncoder().withoutPadding().encodeToString(cbor)
        assertNull(extractTailcatRelayHint("tailcat://connect/$token?port=8000"))
    }

    @Test
    fun `runSpeedtest stops download and upload ramp immediately after HTTP 404`() = runBlocking {
        var dlCalls = 0
        var ulCalls = 0
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.requestUrl?.encodedPath.orEmpty()) {
                    "/local/speedtest/ping" -> MockResponse()
                        .setResponseCode(200)
                        .setBody("""{"ok":true}""")
                    "/local/speedtest/download" -> {
                        dlCalls++
                        MockResponse().setResponseCode(404)
                    }
                    "/local/speedtest/upload" -> {
                        ulCalls++
                        MockResponse().setResponseCode(404)
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start()
        try {
            val base = server.url("/").toString().trimEnd('/')
            val st = MobileNetworkDiagnosticsRunner.runSpeedtest(OkHttpClient(), base, "tok", routeLabel = "direct")
            assertTrue(st.ok)
            assertEquals(1, dlCalls)
            assertEquals(1, ulCalls)
            assertNull(st.downloadMbps)
            assertNull(st.uploadMbps)
            assertEquals("direct", st.route)
            val txt = MobileNetworkDiagnosticsRunner.formatReportText(
                MobileNetworkDiagnosticsRunner.runFourCategoryDiagnostics(
                    baseClient = OkHttpClient(),
                    effectiveUrl = base,
                    gatewayUrl = "https://prokbot.cosfoc.com",
                    fallbackDirectUrl = "https://prokbot.cosfoc.com",
                    token = "tok",
                    routeLabel = "direct",
                    liveSseState = StreamConnectionState.CONNECTED,
                    lastEventId = null,
                    tailcat = null
                ),
                st,
                "0.3.10",
                true
            )
            assertTrue(txt.contains("- Route: direct"))
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `resolveDiagnosticsTarget forces direct HTTPS when preferTailcat is false even if stale tailcat route cached`() {
        val (targetUrl, routeHint) = resolveDiagnosticsTarget(
            preferTailcatRoute = false,
            tailcatEnabled = true,
            fallbackDirect = "https://prokbot.cosfoc.com",
            resolvedGatewayUrl = "http://127.0.0.1:45678",
            liveRouteDescriptor = "tailcat-relay",
            homeRouteLabel = "tailcat-relay",
            isTailcatFallbackActive = false,
            recoveredTailcatUrl = null,
            allowFallbackOnTailcatUnreachable = true
        )
        assertEquals("https://prokbot.cosfoc.com", targetUrl)
        assertEquals("direct", routeHint)
        val tc = TailcatDiagnosticSnapshot(
            enabled = true,
            state = "ready",
            listening = true,
            path = "relay",
            error = null,
            relayHint = "tc304a.ipn.dev"
        )
        assertEquals("direct", resolveEffectiveRouteLabel(targetUrl, routeHint, tc))

        // Successful Tailcat recovery clears fallbackActive before resolveDiagnosticsTarget runs:
        // recoveredTailcatUrl must still take precedence even when resolvedGatewayUrl is null.
        val (recoveredUrl, recoveredHint) = resolveDiagnosticsTarget(
            preferTailcatRoute = true,
            tailcatEnabled = true,
            fallbackDirect = "https://prokbot.cosfoc.com",
            resolvedGatewayUrl = null,
            liveRouteDescriptor = "tailcat-relay",
            homeRouteLabel = "fallback",
            isTailcatFallbackActive = false,
            recoveredTailcatUrl = "http://127.0.0.1:48570",
            allowFallbackOnTailcatUnreachable = false
        )
        assertEquals("http://127.0.0.1:48570", recoveredUrl)
        assertEquals("tailcat-relay", recoveredHint)

        // Legitimate HTTP relay route label on Public HTTPS is preserved.
        val (relayHttpUrl, relayHttpHint) = resolveDiagnosticsTarget(
            preferTailcatRoute = false,
            tailcatEnabled = false,
            fallbackDirect = "https://relay.example.com",
            resolvedGatewayUrl = "https://relay.example.com",
            liveRouteDescriptor = "direct",
            homeRouteLabel = "relay",
            isTailcatFallbackActive = false,
            recoveredTailcatUrl = null,
            allowFallbackOnTailcatUnreachable = true
        )
        assertEquals("https://relay.example.com", relayHttpUrl)
        assertEquals("relay", relayHttpHint)

        // When preferTailcatRoute=true and Tailcat is in fallback, speedtest can fall back to direct HTTPS
        // while diagnostics reports unreachable so the user sees the fallback probe hint.
        val (diagWhenTcDown, diagHint) = resolveDiagnosticsTarget(
            preferTailcatRoute = true,
            tailcatEnabled = true,
            fallbackDirect = "https://prokbot.cosfoc.com",
            resolvedGatewayUrl = "https://prokbot.cosfoc.com",
            liveRouteDescriptor = "fallback",
            homeRouteLabel = "fallback",
            isTailcatFallbackActive = true,
            recoveredTailcatUrl = null,
            allowFallbackOnTailcatUnreachable = false
        )
        assertNull(diagWhenTcDown)
        assertEquals("tailcat", diagHint)

        val (speedWhenTcDown, speedHint) = resolveDiagnosticsTarget(
            preferTailcatRoute = true,
            tailcatEnabled = true,
            fallbackDirect = "https://prokbot.cosfoc.com",
            resolvedGatewayUrl = "https://prokbot.cosfoc.com",
            liveRouteDescriptor = "fallback",
            homeRouteLabel = "fallback",
            isTailcatFallbackActive = true,
            recoveredTailcatUrl = null,
            allowFallbackOnTailcatUnreachable = true
        )
        assertEquals("https://prokbot.cosfoc.com", speedWhenTcDown)
        assertEquals("fallback", speedHint)
    }
}
