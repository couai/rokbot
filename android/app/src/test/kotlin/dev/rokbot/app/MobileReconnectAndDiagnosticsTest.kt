package dev.rokbot.app

import dev.rokbot.app.data.remote.HostHttpException
import dev.rokbot.app.data.remote.MobileNetworkDiagnosticsRunner
import dev.rokbot.app.data.remote.StreamConnectionState
import dev.rokbot.app.data.remote.TailcatDiagnosticSnapshot
import dev.rokbot.app.data.remote.extractTailcatRelayHint
import dev.rokbot.app.data.remote.redactDiagnosticsText
import dev.rokbot.app.data.repo.humanizeReconnectFailure
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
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
        } finally {
            server.shutdown()
        }
    }
}
