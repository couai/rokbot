package dev.rokbot.app

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.chat.VoiceWsDisposeAction
import dev.rokbot.app.ui.chat.resolveVoiceWsDisposeAction
import dev.rokbot.app.ui.detail.buildCanvasLoadHeaders
import dev.rokbot.app.ui.detail.isAllowedCanvasNavigation
import dev.rokbot.app.ui.detail.isValidCanvasAppUrl
import dev.rokbot.app.ui.plugins.WebViewDownloadHelper
import dev.rokbot.app.ui.plugins.buildPluginPanelHeaders
import dev.rokbot.app.ui.plugins.isAllowedPluginPanelNavigation
import dev.rokbot.app.ui.plugins.isValidHttpOrHttpsPanelUrl
import dev.rokbot.app.ui.plugins.shouldEnablePluginPanelDownloadBridge
import dev.rokbot.app.ui.plugins.validateAndResolveOpenPanelUrl
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.Collections

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave40SecurityAndPrewarmTest {

    private lateinit var context: Context
    private lateinit var db: LocalCacheDb

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("rokbot_native", Context.MODE_PRIVATE).edit().clear().commit()
        resetCachedToken()
        db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
    }

    @After
    fun tearDown() {
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        Storage.clearCredentials(context)
        resetCachedToken()
        db.close()
    }

    private fun resetCachedToken() {
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, null)
        plainField.set(null, null)
    }

    private fun seedPairedCredentials(gatewayUrl: String, token: String) {
        val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
        val fakeCipher = "test-cipher-$token"
        prefs.edit()
            .putString("token", fakeCipher)
            .putString("gatewayUrl", gatewayUrl)
            .putString("deviceId", "dev-wave40")
            .commit()
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, fakeCipher)
        plainField.set(null, token)
    }

    // --- P0 #1: PluginWebPanelDialog & openPanelUrl hardening ---

    @Test
    fun `validateAndResolveOpenPanelUrl resolves safe paths and rejects unsafe schemes or spoofing`() {
        val gw = "https://hub.rokbot.dev"
        assertEquals(
            "https://hub.rokbot.dev/plugins/agy-remote/?ticket=t1",
            validateAndResolveOpenPanelUrl("/plugins/agy-remote/?ticket=t1", gw)
        )
        assertEquals(
            "https://hub.rokbot.dev/plugins/demo/panel",
            validateAndResolveOpenPanelUrl("plugins/demo/panel", gw)
        )
        assertEquals(
            "https://docs.example.com/guide",
            validateAndResolveOpenPanelUrl("https://docs.example.com/guide", gw)
        )

        assertNull(validateAndResolveOpenPanelUrl(null, gw))
        assertNull(validateAndResolveOpenPanelUrl("   ", gw))
        assertNull(validateAndResolveOpenPanelUrl("/plugins/a", null))
        assertNull(validateAndResolveOpenPanelUrl("//evil.example/phish", gw))
        assertNull(validateAndResolveOpenPanelUrl("javascript:alert(1)", gw))
        assertNull(validateAndResolveOpenPanelUrl("JAVASCRIPT:alert(1)", gw))
        assertNull(validateAndResolveOpenPanelUrl("file:///etc/passwd", gw))
        assertNull(validateAndResolveOpenPanelUrl("data:text/html,<script>alert(1)</script>", gw))
        assertNull(validateAndResolveOpenPanelUrl("content://com.android.contacts/data", gw))
        assertNull(validateAndResolveOpenPanelUrl("intent://scan/#Intent;end", gw))
        assertNull(validateAndResolveOpenPanelUrl("https://user@hub.rokbot.dev/x", gw))
        assertNull(validateAndResolveOpenPanelUrl("https://hub.rokbot.dev\n/x", gw))
        assertFalse(isValidHttpOrHttpsPanelUrl("javascript:alert(1)"))
    }

    @Test
    fun `PluginWebPanelDialog attaches Bearer and download JS bridge only for exact gateway origin`() {
        val gw = "https://hub.rokbot.dev"
        val token = "panel-secret-token"

        assertEquals(
            mapOf("Authorization" to "Bearer $token"),
            buildPluginPanelHeaders("https://hub.rokbot.dev:443/plugins/agy-remote/", gw, token)
        )
        assertTrue(shouldEnablePluginPanelDownloadBridge("https://hub.rokbot.dev/plugins/agy-remote/", gw))

        // External, scheme-downgraded, port-mismatched, or userInfo-spoofed URLs get neither Bearer nor JS bridge
        val untrusted = listOf(
            "https://evil.example/steal",
            "http://hub.rokbot.dev/plugins/agy-remote/",
            "https://hub.rokbot.dev:8443/plugins/agy-remote/",
            "https://hub.rokbot.dev.evil.com/plugins/agy-remote/",
            "https://attacker@hub.rokbot.dev/plugins/agy-remote/",
            "javascript:alert(1)",
            "file:///etc/passwd"
        )
        for (url in untrusted) {
            assertEquals("No Bearer for $url", emptyMap<String, String>(), buildPluginPanelHeaders(url, gw, token))
            assertFalse("No JS bridge for $url", shouldEnablePluginPanelDownloadBridge(url, gw))
            assertFalse("shouldAttachBearerAuth must reject $url", WebViewDownloadHelper.shouldAttachBearerAuth(url, gw))
        }
    }

    @Test
    fun `isAllowedPluginPanelNavigation restricts WebView strictly to validated same origin`() {
        val gw = "https://hub.rokbot.dev"
        val gatewayPanel = "https://hub.rokbot.dev/plugins/agy-remote/?ticket=1"

        assertTrue(isAllowedPluginPanelNavigation("https://hub.rokbot.dev/plugins/agy-remote/c/123", gw, gatewayPanel))
        assertTrue(isAllowedPluginPanelNavigation("about:blank", gw, gatewayPanel))
        assertFalse(isAllowedPluginPanelNavigation("https://evil.example/phish", gw, gatewayPanel))
        assertFalse(isAllowedPluginPanelNavigation("http://hub.rokbot.dev/plugins/agy-remote/", gw, gatewayPanel))
        assertFalse(isAllowedPluginPanelNavigation("javascript:alert(1)", gw, gatewayPanel))
        assertFalse(isAllowedPluginPanelNavigation("file:///etc/hosts", gw, gatewayPanel))

        // External panel is confined to its own initial origin and cannot even pivot into gatewayOrigin
        val externalPanel = "https://docs.example.com/start"
        assertTrue(isAllowedPluginPanelNavigation("https://docs.example.com/next", gw, externalPanel))
        assertFalse(isAllowedPluginPanelNavigation("https://other.example.com/x", gw, externalPanel))
        assertFalse(isAllowedPluginPanelNavigation("https://hub.rokbot.dev/plugins/agy-remote/", gw, externalPanel))
    }

    // --- P1 #3: prewarmChat preserves server unread state ---

    @Test
    fun `prewarmChat uses read-only transcript RPC and never calls openAgentWindowed or markAgentRead`() = runBlocking {
        val server = MockWebServer()
        val rpcMethods = Collections.synchronizedList(mutableListOf<String>())
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                val body = request.body.readUtf8()
                val method = Regex(""""method"\s*:\s*"([^"]+)"""").find(body)?.groupValues?.getOrNull(1)
                    ?: path.substringAfter("/api/").substringBefore('?')
                rpcMethods.add(method)
                return when (method) {
                    "getAgentTranscriptWindow" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody(
                            """
                            {
                              "entries": [
                                {"kind":"message","id":"m-1","role":"assistant","content":"unread tail message","timestampMs":1700000000000,"seq":10}
                              ],
                              "total": 1,
                              "hasMore": false
                            }
                            """.trimIndent()
                        )
                    else -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody("""{"items":[],"suggestions":[]}""")
                }
            }
        }
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            seedPairedCredentials(baseUrl, "tok-prewarm-test")
            val client = OkHttpClient()
            val api = HostApiService(context, client)
            val stream = HostEventStream(context, client) { null }
            val repository = ChatRepository(context, api, stream, db)

            repository.prewarmChat("agent-unread")

            val deadline = System.currentTimeMillis() + 5_000L
            while (System.currentTimeMillis() < deadline && !rpcMethods.contains("getAgentTranscriptWindow")) {
                delay(25L)
            }
            // Allow any sibling launch in prewarmChat to finish dispatching
            delay(150L)

            assertTrue("Expected getAgentTranscriptWindow to be called, got $rpcMethods", rpcMethods.contains("getAgentTranscriptWindow"))
            assertFalse("prewarmChat must NEVER call openAgentWindowed", rpcMethods.contains("openAgentWindowed"))
            assertFalse("prewarmChat must NEVER call markAgentRead", rpcMethods.contains("markAgentRead"))
            assertFalse("prewarmChat must NEVER call markAgentViewed", rpcMethods.contains("markAgentViewed"))

            val hostId = dev.rokbot.app.data.local.HostKeyHelper.hostId(
                Storage.getGatewayUrl(context),
                Storage.getDeviceId(context),
                Storage.getAccountUserId(context) ?: Storage.getAccountUsername(context)
            )
            val scopedKey = dev.rokbot.app.data.local.HostKeyHelper.scopedKey(hostId, "agent-unread")
            val defaultScopedKey = dev.rokbot.app.data.local.HostKeyHelper.scopedKey("default", "agent-unread")
            val pollEnd = System.currentTimeMillis() + 3_000L
            var scoped = db.transcriptCacheDao().getTranscript(scopedKey)
                ?: db.transcriptCacheDao().getTranscript(defaultScopedKey)
            while (scoped == null && System.currentTimeMillis() < pollEnd) {
                delay(25L)
                scoped = db.transcriptCacheDao().getTranscript(scopedKey)
                    ?: db.transcriptCacheDao().getTranscript(defaultScopedKey)
            }
            assertNotNull("Expected prewarmed tail persisted to transcriptCacheDao", scoped)
            assertTrue(scoped!!.entriesJson.contains("unread tail message"))
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `prewarmChat falls back to getAgentTranscriptTail when getAgentTranscriptWindow is unsupported without calling openAgentWindowed`() {
        val server = MockWebServer()
        val rpcMethods = Collections.synchronizedList(mutableListOf<String>())
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                val method = path.substringAfter("/api/").substringBefore('?')
                rpcMethods.add(method)
                return when (method) {
                    "getAgentTranscriptWindow" -> MockResponse()
                        .setResponseCode(404)
                        .addHeader("Content-Type", "application/json")
                        .setBody("""{"error":"Unknown method getAgentTranscriptWindow"}""")
                    "getAgentTranscriptTail" -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody(
                            """
                            {
                              "entries": [
                                {"id":"m-2","role":"assistant","text":"legacy tail message","timestampMs":1700000001000,"seq":11}
                              ],
                              "total": 1,
                              "hasMore": false
                            }
                            """.trimIndent()
                        )
                    else -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody("""{"items":[],"suggestions":[]}""")
                }
            }
        }
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            seedPairedCredentials(baseUrl, "tok-prewarm-legacy")
            val client = OkHttpClient()
            val api = HostApiService(context, client)
            val stream = HostEventStream(context, client) { null }
            val repository = ChatRepository(context, api, stream, db)

            repository.prewarmChat("agent-legacy")

            val deadline = System.currentTimeMillis() + 5_000L
            while (System.currentTimeMillis() < deadline && !rpcMethods.contains("getAgentTranscriptTail")) {
                Thread.sleep(25L)
            }
            Thread.sleep(150L)

            assertTrue("Expected getAgentTranscriptTail fallback, got $rpcMethods", rpcMethods.contains("getAgentTranscriptTail"))
            assertFalse("prewarmChat must NEVER call openAgentWindowed", rpcMethods.contains("openAgentWindowed"))
            assertFalse("prewarmChat must NEVER call markAgentRead", rpcMethods.contains("markAgentRead"))
            assertFalse("prewarmChat must NEVER call markAgentViewed", rpcMethods.contains("markAgentViewed"))
        } finally {
            server.shutdown()
        }
    }

    // --- P1 #4: CanvasScreen navigation & Bearer hardening ---

    @Test
    fun `CanvasScreen restricts navigation and attaches Bearer only to paired gateway origin`() {
        val gw = "https://hub.rokbot.dev"
        val token = "canvas-secret-token"

        assertEquals(
            mapOf("Authorization" to "Bearer $token"),
            buildCanvasLoadHeaders("https://hub.rokbot.dev/canvas/app/c1?theme=dark", gw, token)
        )
        assertEquals(
            emptyMap<String, String>(),
            buildCanvasLoadHeaders("https://external.example.com/app?theme=dark", gw, token)
        )
        assertEquals(
            emptyMap<String, String>(),
            buildCanvasLoadHeaders("http://hub.rokbot.dev/canvas/app/c1", gw, token)
        )
        assertEquals(
            emptyMap<String, String>(),
            buildCanvasLoadHeaders("https://user@hub.rokbot.dev/canvas/app/c1", gw, token)
        )

        // HTML canvas (initialAppUrl = null) allows only gatewayOrigin + about:blank
        assertTrue(isAllowedCanvasNavigation("https://hub.rokbot.dev/assets/chart.js", gw, null))
        assertTrue(isAllowedCanvasNavigation("about:blank", gw, null))
        assertFalse(isAllowedCanvasNavigation("https://evil.example/steal", gw, null))
        assertFalse(isAllowedCanvasNavigation("http://hub.rokbot.dev/assets/chart.js", gw, null))
        assertFalse(isAllowedCanvasNavigation("javascript:alert(1)", gw, null))

        // External appUrl canvas is confined to its own origin and cannot navigate to gateway or arbitrary hosts
        val extApp = "https://viz.example.com/embed?theme=dark"
        assertTrue(isAllowedCanvasNavigation("https://viz.example.com/page2", gw, extApp))
        assertFalse(isAllowedCanvasNavigation("https://hub.rokbot.dev/api/secret", gw, extApp))
        assertFalse(isAllowedCanvasNavigation("https://other.example.org/", gw, extApp))

        assertFalse(isValidCanvasAppUrl("javascript:alert(1)"))
        assertFalse(isValidCanvasAppUrl("file:///etc/passwd"))
        assertTrue(isValidCanvasAppUrl("https://viz.example.com/embed"))
    }

    // --- P2 #4: VoiceCallOverlay reconnect dispose must not send session.close ---

    @Test
    fun `resolveVoiceWsDisposeAction suppresses session close during automatic reconnect`() {
        // Automatic / manual reconnect disposes old generation without sending session.close
        assertEquals(
            VoiceWsDisposeAction.CLOSE_WITHOUT_SESSION_CLOSE,
            resolveVoiceWsDisposeAction(hasActiveSocket = true, userEndedCall = false, isReconnectDispose = true)
        )

        // Final teardown while call is still active sends session.close
        assertEquals(
            VoiceWsDisposeAction.SEND_CLOSE_AND_CLOSE,
            resolveVoiceWsDisposeAction(hasActiveSocket = true, userEndedCall = false, isReconnectDispose = false)
        )

        // Explicit hangup already sent session.close and cleared socket; no duplicate close
        assertEquals(
            VoiceWsDisposeAction.CLOSE_WITHOUT_SESSION_CLOSE,
            resolveVoiceWsDisposeAction(hasActiveSocket = true, userEndedCall = true, isReconnectDispose = false)
        )
        assertEquals(
            VoiceWsDisposeAction.NO_OP,
            resolveVoiceWsDisposeAction(hasActiveSocket = false, userEndedCall = false, isReconnectDispose = false)
        )
        assertEquals(
            VoiceWsDisposeAction.NO_OP,
            resolveVoiceWsDisposeAction(hasActiveSocket = false, userEndedCall = true, isReconnectDispose = true)
        )
    }
}
