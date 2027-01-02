package dev.rokbot.app

import android.app.NotificationManager
import android.content.Context
import android.net.Uri
import android.os.Looper
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.local.SavedAccountStore
import dev.rokbot.app.data.local.VoiceCallCrashJournal
import dev.rokbot.app.data.local.VoiceCallCrashJournalEntry
import dev.rokbot.app.data.model.ActiveProgress
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.PendingAction
import dev.rokbot.app.data.model.VoiceCallTurn
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.live.LiveActivityManager
import dev.rokbot.app.ui.chat.cards.MCP_APP_SANDBOX_BASE_URL
import dev.rokbot.app.ui.chat.cards.configureSandboxedMcpWebView
import dev.rokbot.app.ui.chat.cards.isAllowedMcpAppResourceUrl
import dev.rokbot.app.ui.chat.cards.wrapMcpAppSandboxedHtml
import dev.rokbot.app.ui.chat.prunePreviewAndViewerCache
import dev.rokbot.app.ui.chat.withVoiceLiveTempFile
import dev.rokbot.app.widget.WidgetDeckItem
import dev.rokbot.app.widget.WidgetDeckSnapshot
import dev.rokbot.app.widget.WidgetDeckStore
import dev.rokbot.nativeapp.ConnectionHistory
import dev.rokbot.nativeapp.PluginWorkbenchActivity
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.TailcatManager
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import java.io.File
import java.io.IOException
import java.net.InetAddress
import java.security.KeyStore
import java.security.SecureRandom
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave57AndroidHardeningTest {

    private lateinit var context: Context
    private val testMainDispatcher = UnconfinedTestDispatcher()

    @Before
    fun setUp() {
        Dispatchers.setMain(testMainDispatcher)
        context = ApplicationProvider.getApplicationContext()
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("rokbot_native", Context.MODE_PRIVATE).edit().clear().commit()
        resetCachedToken()
        TailcatManager.get().clear()
        LiveActivityManager.cancelAll(context)
        VoiceCallCrashJournal.clear(context)
        WidgetDeckStore.clear(context)
    }

    @After
    fun tearDown() {
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        LiveActivityManager.cancelAll(context)
        VoiceCallCrashJournal.clear(context)
        WidgetDeckStore.clear(context)
        Storage.clearCredentials(context)
        resetCachedToken()
        TailcatManager.get().clear()
        Dispatchers.resetMain()
    }

    private fun resetCachedToken() {
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, null)
        plainField.set(null, null)
    }

    private fun seedPairedCredentials(
        gatewayUrl: String,
        token: String,
        deviceId: String = "dev-wave57",
        username: String = "alice"
    ) {
        val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
        val fakeCipher = "test-cipher-$token"
        prefs.edit()
            .putString("token", fakeCipher)
            .putString("gatewayUrl", gatewayUrl)
            .putString("deviceId", deviceId)
            .putString("accountUsername", username)
            .putString("accountDisplayName", "Alice")
            .putString("accountRole", "admin")
            .putBoolean("tailcatEnabled", false)
            .putBoolean("preferTailcat", false)
            .commit()
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, fakeCipher)
        plainField.set(null, token)
    }

    private fun createSelfSignedHttpsContext(): Pair<SSLContext, X509TrustManager> {
        val ksFile = File.createTempFile("wave57-tls-", ".p12").apply { delete() }
        try {
            val keytoolPath = File(System.getProperty("java.home"), "bin/keytool").absolutePath
            val proc = ProcessBuilder(
                keytoolPath,
                "-genkeypair",
                "-alias", "test",
                "-keyalg", "RSA",
                "-keysize", "2048",
                "-validity", "1",
                "-keystore", ksFile.absolutePath,
                "-storetype", "PKCS12",
                "-storepass", "changeit",
                "-keypass", "changeit",
                "-dname", "CN=127.0.0.1",
                "-ext", "SAN=IP:127.0.0.1,DNS:localhost"
            ).redirectErrorStream(true).start()
            val exitCode = proc.waitFor()
            assertEquals("keytool failed: ${proc.inputStream.bufferedReader().readText()}", 0, exitCode)

            val ks = KeyStore.getInstance("PKCS12").apply {
                ksFile.inputStream().use { load(it, "changeit".toCharArray()) }
            }
            val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
                init(ks, "changeit".toCharArray())
            }
            val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply {
                init(ks)
            }
            val sslContext = SSLContext.getInstance("TLS").apply {
                init(kmf.keyManagers, tmf.trustManagers, SecureRandom())
            }
            val trustManager = tmf.trustManagers.filterIsInstance<X509TrustManager>().first()
            return sslContext to trustManager
        } finally {
            ksFile.delete()
        }
    }

    private fun fakeWebRequest(url: String, isMainFrame: Boolean = true): WebResourceRequest =
        object : WebResourceRequest {
            override fun getUrl(): Uri = Uri.parse(url)
            override fun isForMainFrame(): Boolean = isMainFrame
            override fun isRedirect(): Boolean = false
            override fun hasGesture(): Boolean = false
            override fun getMethod(): String = "GET"
            override fun getRequestHeaders(): MutableMap<String, String> = mutableMapOf()
        }

    // -------------------------------------------------------------------------
    // 1. P1: McpAppCard sandboxed WebView & HTML CSP wrapper
    // -------------------------------------------------------------------------

    @Test
    fun `P1 McpAppCard sandbox base url and HTML CSP wrapper strip unsafe tags and enforce strict CSP`() {
        assertEquals("https://mcp-app.rokbot.invalid/", MCP_APP_SANDBOX_BASE_URL)
        assertFalse(MCP_APP_SANDBOX_BASE_URL.contains("rokbot.local"))

        val malicious = """
            <!doctype html>
            <html>
            <head>
              <base href="https://evil.example/">
              <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-eval'">
              <meta http-equiv="Content-Security-Policy-Report-Only" content="connect-src *">
            </head>
            <body><div>MCP</div></body>
            </html>
        """.trimIndent()

        val wrapped = wrapMcpAppSandboxedHtml(malicious, isDark = true)
        assertFalse(wrapped.contains("https://evil.example/", ignoreCase = true))
        assertFalse(wrapped.contains("unsafe-eval", ignoreCase = true))
        assertFalse(wrapped.contains("Content-Security-Policy-Report-Only", ignoreCase = true))
        assertTrue(wrapped.contains("default-src 'none'"))
        assertTrue(wrapped.contains("connect-src 'none'"))
        assertTrue(wrapped.contains("form-action 'none'"))
        assertTrue(wrapped.contains("base-uri 'none'"))
        assertTrue(wrapped.contains("frame-src 'none'"))
        assertTrue(wrapped.contains("object-src 'none'"))

        assertTrue(isAllowedMcpAppResourceUrl("about:blank"))
        assertTrue(isAllowedMcpAppResourceUrl("data:image/png;base64,AAAA"))
        assertFalse(isAllowedMcpAppResourceUrl(null))
        assertFalse(isAllowedMcpAppResourceUrl(""))
        assertFalse(isAllowedMcpAppResourceUrl("https://hub.rokbot.dev/api/secret"))
        assertFalse(isAllowedMcpAppResourceUrl("http://127.0.0.1:8080/"))
        assertFalse(isAllowedMcpAppResourceUrl("file:///etc/passwd"))
        assertFalse(isAllowedMcpAppResourceUrl("content://com.android.providers/1"))
        assertFalse(isAllowedMcpAppResourceUrl("javascript:alert(1)"))
    }

    @Test
    fun `P1 configureSandboxedMcpWebView locks down settings cookies navigation and subresources`() {
        val cookieMgr = CookieManager.getInstance()
        cookieMgr.setAcceptCookie(true)

        val webView = WebView(context)
        try {
            configureSandboxedMcpWebView(webView)
            val s = webView.settings
            assertTrue(s.javaScriptEnabled)
            assertTrue(s.blockNetworkLoads)
            assertFalse(s.domStorageEnabled)
            assertFalse(s.databaseEnabled)
            assertFalse(s.allowFileAccess)
            assertFalse(s.allowContentAccess)
            assertFalse(s.supportMultipleWindows())
            assertFalse(s.javaScriptCanOpenWindowsAutomatically)
            assertEquals(WebSettings.MIXED_CONTENT_NEVER_ALLOW, s.mixedContentMode)
            assertTrue(cookieMgr.acceptCookie())
            assertFalse(cookieMgr.acceptThirdPartyCookies(webView))

            val client = webView.webViewClient
            assertNotNull(client)
            assertTrue(client.shouldOverrideUrlLoading(webView, fakeWebRequest("https://hub.rokbot.dev/")))
            assertTrue(client.shouldOverrideUrlLoading(webView, fakeWebRequest("http://127.0.0.1:18990/")))
            assertTrue(client.shouldOverrideUrlLoading(webView, fakeWebRequest("javascript:alert(1)")))

            assertNull(client.shouldInterceptRequest(webView, fakeWebRequest("about:blank", isMainFrame = false)))
            assertNull(client.shouldInterceptRequest(webView, fakeWebRequest("data:text/plain,ok", isMainFrame = false)))

            val blockedHttps = client.shouldInterceptRequest(webView, fakeWebRequest("https://evil.example/a.js", isMainFrame = false))
            val blockedLoopback = client.shouldInterceptRequest(webView, fakeWebRequest("http://127.0.0.1:8080/secret", isMainFrame = false))
            val blockedFile = client.shouldInterceptRequest(webView, fakeWebRequest("file:///etc/hosts", isMainFrame = false))
            assertNotNull(blockedHttps)
            assertNotNull(blockedLoopback)
            assertNotNull(blockedFile)
            assertEquals(0, blockedHttps!!.data.readBytes().size)
        } finally {
            webView.stopLoading()
            webView.destroy()
        }
    }

    // -------------------------------------------------------------------------
    // 2. P1: LiveActivityManager, WidgetDeckStore & VoiceCallCrashJournal reset
    // -------------------------------------------------------------------------

    @Test
    fun `P1 LiveActivityManager cancelAll cancels both notifications and clears internal state`() {
        val nm = context.getSystemService(NotificationManager::class.java)!!
        val shadowNm = Shadows.shadowOf(nm)

        LiveActivityManager.onUserTaskHint("atlas", "请帮我排查测试问题")
        LiveActivityManager.onAgentsSnapshot(
            context,
            listOf(
                AgentSummary(
                    id = "atlas",
                    name = "Atlas",
                    isRunning = true,
                    activeProgress = ActiveProgress(title = "执行任务", runningWorkers = 1)
                ),
                AgentSummary(
                    id = "scout",
                    name = "Scout",
                    pendingAction = PendingAction(kind = "shell_approval", since = 1000L, entryId = "e1")
                )
            )
        )

        assertNotNull(shadowNm.getNotification(LiveActivityManager.ID_LIVE_TASK))
        assertNotNull(shadowNm.getNotification(LiveActivityManager.ID_LIVE_APPROVAL))
        assertEquals("scout", LiveActivityManager.activeApprovalAgentIdForTest())
        assertTrue(LiveActivityManager.activeRunIdsForTest().contains("atlas"))
        assertTrue(LiveActivityManager.cachedAgentNamesForTest().isNotEmpty())

        LiveActivityManager.cancelAll(context)

        assertNull(shadowNm.getNotification(LiveActivityManager.ID_LIVE_TASK))
        assertNull(shadowNm.getNotification(LiveActivityManager.ID_LIVE_APPROVAL))
        assertNull(LiveActivityManager.activeApprovalAgentIdForTest())
        assertTrue(LiveActivityManager.activeRunIdsForTest().isEmpty())
        assertTrue(LiveActivityManager.cachedAgentNamesForTest().isEmpty())
        assertEquals(0, LiveActivityManager.pendingTaskCountForTest())
    }

    @Test
    fun `P1 LiveActivityManager onAgentsSnapshot cancels stale approval when roster has no matching approval`() {
        val nm = context.getSystemService(NotificationManager::class.java)!!
        val shadowNm = Shadows.shadowOf(nm)

        LiveActivityManager.onAgentsSnapshot(
            context,
            listOf(
                AgentSummary(
                    id = "scout",
                    name = "Scout",
                    pendingAction = PendingAction(kind = "shell_approval", since = 1000L, entryId = "e1")
                )
            )
        )
        assertNotNull(shadowNm.getNotification(LiveActivityManager.ID_LIVE_APPROVAL))
        assertEquals("scout", LiveActivityManager.activeApprovalAgentIdForTest())

        // Switched roster where scout is absent -> stale approval must be cancelled
        LiveActivityManager.onAgentsSnapshot(
            context,
            listOf(AgentSummary(id = "nova", name = "Nova", isRunning = false))
        )
        assertNull(shadowNm.getNotification(LiveActivityManager.ID_LIVE_APPROVAL))
        assertNull(LiveActivityManager.activeApprovalAgentIdForTest())
    }

    @Test
    fun `P1 switchSavedAccount unpairCurrentHost and onPairingStateChanged reset LiveActivity WidgetDeck and VoiceCallCrashJournal`() = runBlocking {
        val server = MockWebServer()
        server.start()
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
        val nm = context.getSystemService(NotificationManager::class.java)!!
        val shadowNm = Shadows.shadowOf(nm)
        var stream: HostEventStream? = null
        var repo: ChatRepository? = null

        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            seedPairedCredentials(gatewayUrl = baseUrl, token = "tok-a", deviceId = "dev-a", username = "alice")
            val entryA = ConnectionHistory.recordCurrent(context)
            assertNotNull(entryA)
            SavedAccountStore.upsertCurrent(context)

            val api = HostApiService(context, OkHttpClient(), gatewayUrlProvider = { baseUrl }, tokenProvider = { "tok-a" })
            stream = HostEventStream(context, OkHttpClient()) { baseUrl }
            val createdRepo = ChatRepository(context, api, stream, db)
            repo = createdRepo

            // Seed LiveActivity, WidgetDeckStore, and VoiceCallCrashJournal for account A
            LiveActivityManager.onAgentsSnapshot(
                context,
                listOf(
                    AgentSummary(
                        id = "atlas",
                        name = "Atlas",
                        isRunning = true,
                        activeProgress = ActiveProgress(title = "Run A", runningWorkers = 1)
                    ),
                    AgentSummary(
                        id = "scout",
                        name = "Scout",
                        pendingAction = PendingAction(kind = "approval", since = 1000L, entryId = "e1")
                    )
                )
            )
            WidgetDeckStore.save(
                context,
                WidgetDeckSnapshot(
                    isPaired = true,
                    items = listOf(WidgetDeckItem(agentId = "atlas", name = "Atlas", tier = "running"))
                )
            )
            WidgetDeckStore.saveRotationState(context, step = 2, atMs = 999L, canonicalHeroId = "atlas", ctx = "default")
            VoiceCallCrashJournal.checkpoint(
                context,
                VoiceCallCrashJournalEntry(
                    hostId = createdRepo.refreshHostId(),
                    agentId = "atlas",
                    agentName = "Atlas",
                    callId = "call-a",
                    startedAtMs = 1_000L,
                    lastCheckpointAtMs = 10_000L,
                    turns = listOf(VoiceCallTurn(id = "t1", speaker = "user", text = "hi"))
                )
            )
            assertNotNull(WidgetDeckStore.load(context))
            assertNotNull(VoiceCallCrashJournal.readPending(context))
            assertNotNull(shadowNm.getNotification(LiveActivityManager.ID_LIVE_TASK))
            assertNotNull(shadowNm.getNotification(LiveActivityManager.ID_LIVE_APPROVAL))

            // 1. switchSavedAccount clears all three
            val switchRes = createdRepo.switchSavedAccount(entryA!!.id)
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertTrue(switchRes.isSuccess)
            assertNull(shadowNm.getNotification(LiveActivityManager.ID_LIVE_TASK))
            assertNull(shadowNm.getNotification(LiveActivityManager.ID_LIVE_APPROVAL))
            assertNull(LiveActivityManager.activeApprovalAgentIdForTest())
            assertNull(WidgetDeckStore.load(context))
            assertEquals(0, WidgetDeckStore.loadRotationState(context).step)
            assertNull(VoiceCallCrashJournal.readPending(context))
            assertNull(createdRepo.pendingCallCrashRecovery.value)

            // 2. Re-seed LiveActivity and verify unpairCurrentHost() clears it
            LiveActivityManager.onAgentsSnapshot(
                context,
                listOf(
                    AgentSummary(
                        id = "atlas",
                        name = "Atlas",
                        isRunning = true,
                        activeProgress = ActiveProgress(title = "Run B", runningWorkers = 1)
                    ),
                    AgentSummary(
                        id = "scout",
                        name = "Scout",
                        pendingAction = PendingAction(kind = "approval", since = 2000L, entryId = "e2")
                    )
                )
            )
            assertNotNull(shadowNm.getNotification(LiveActivityManager.ID_LIVE_TASK))
            assertNotNull(shadowNm.getNotification(LiveActivityManager.ID_LIVE_APPROVAL))

            createdRepo.unpairCurrentHost()
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertNull(shadowNm.getNotification(LiveActivityManager.ID_LIVE_TASK))
            assertNull(shadowNm.getNotification(LiveActivityManager.ID_LIVE_APPROVAL))

            // 3. Re-seed LiveActivity while unpaired and verify onPairingStateChanged() clears it
            LiveActivityManager.onAgentsSnapshot(
                context,
                listOf(
                    AgentSummary(
                        id = "scout",
                        name = "Scout",
                        pendingAction = PendingAction(kind = "approval", since = 3000L, entryId = "e3")
                    )
                )
            )
            assertNotNull(shadowNm.getNotification(LiveActivityManager.ID_LIVE_APPROVAL))
            createdRepo.onPairingStateChanged()
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertNull(shadowNm.getNotification(LiveActivityManager.ID_LIVE_APPROVAL))
        } finally {
            repo?.closeAndAwait() ?: stream?.stopAndAwait()
            db.close()
            server.shutdown()
        }
    }

    // -------------------------------------------------------------------------
    // 3. P2: PluginWorkbenchActivity download helper blocks SSRF & HTTPS downgrade
    // -------------------------------------------------------------------------

    @Test
    fun `P2 PluginWorkbenchActivity download helper permits paired origin and blocks SSRF and HTTPS downgrade`() {
        val pairedServer = MockWebServer()
        val forbiddenServer = MockWebServer()
        val (sslContext, trustManager) = createSelfSignedHttpsContext()
        val httpsServer = MockWebServer()
        val httpTarget = MockWebServer()

        pairedServer.start()
        forbiddenServer.start()
        httpsServer.useHttps(sslContext.socketFactory, false)
        httpsServer.start()
        httpTarget.start()

        try {
            val pairedOrigin = pairedServer.url("/").toString().trimEnd('/')
            seedPairedCredentials(gatewayUrl = pairedOrigin, token = "tok-wb")

            // 1. Paired origin download succeeds
            pairedServer.enqueue(MockResponse().setResponseCode(200).setBody("ok-payload"))
            val pairedClient = PluginWorkbenchActivity.buildDownloadClient(
                context,
                OkHttpClient(),
                CoilImageAuthPolicy.pairedAllowedOrigins(context)
            )
            PluginWorkbenchActivity.executeScopedDownload(pairedClient, "$pairedOrigin/export.txt", null).use { resp ->
                assertEquals(200, resp.code)
                assertEquals("ok-payload", resp.body?.string())
            }

            // 2. Unpaired / SSRF targets (metadata, private, non-paired loopback, DNS rebinding) are blocked
            val rebindHost = "rebind-wb.example.test"
            val customDns = object : Dns {
                override fun lookup(hostname: String): List<InetAddress> {
                    return if (hostname == rebindHost) {
                        listOf(InetAddress.getByName("127.0.0.1"))
                    } else {
                        Dns.SYSTEM.lookup(hostname)
                    }
                }
            }
            val strictClient = PluginWorkbenchActivity.buildDownloadClient(
                context,
                OkHttpClient.Builder().dns(customDns).build(),
                CoilImageAuthPolicy.pairedAllowedOrigins(context)
            )
            val ssrfUrls = listOf(
                "http://169.254.169.254/latest/meta-data/",
                "http://172.16.0.1/secret.zip",
                "http://10.0.0.1/secret.zip",
                "http://100.64.0.1/secret.zip",
                "http://127.0.0.1:${forbiddenServer.port}/secret.zip",
                "http://localhost:${forbiddenServer.port}/secret.zip",
                "http://$rebindHost:${forbiddenServer.port}/secret.zip"
            )
            for (badUrl in ssrfUrls) {
                try {
                    PluginWorkbenchActivity.executeScopedDownload(strictClient, badUrl, null).close()
                    fail("Expected SSRF download target to be blocked: $badUrl")
                } catch (_: IOException) {
                    // expected
                }
            }
            assertEquals("Forbidden loopback server must receive zero requests", 0, forbiddenServer.requestCount)

            // 3. HTTPS -> HTTP downgrade redirect is blocked without hitting HTTP target
            httpsServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", httpTarget.url("/downgraded.bin").toString())
            )
            httpTarget.enqueue(MockResponse().setResponseCode(200).setBody("never"))
            val httpsOrigin = "https://localhost:${httpsServer.port}"
            val tlsBase = OkHttpClient.Builder()
                .sslSocketFactory(sslContext.socketFactory, trustManager)
                .hostnameVerifier { _, _ -> true }
                .build()
            val downgradeClient = PluginWorkbenchActivity.buildDownloadClient(
                context,
                tlsBase,
                listOf(httpsOrigin)
            )
            try {
                PluginWorkbenchActivity.executeScopedDownload(downgradeClient, "$httpsOrigin/file.bin", null).close()
                fail("Expected HTTPS -> HTTP downgrade redirect to be blocked")
            } catch (expected: IOException) {
                assertTrue(
                    "Expected downgrade error, got: ${expected.message}",
                    expected.message?.contains("downgrade", ignoreCase = true) == true
                )
            }
            assertEquals("Downgraded HTTP target must receive zero requests", 0, httpTarget.requestCount)
        } finally {
            pairedServer.shutdown()
            forbiddenServer.shutdown()
            httpsServer.shutdown()
            httpTarget.shutdown()
        }
    }

    // -------------------------------------------------------------------------
    // 4. P2: VoiceCallOverlay & FilePreviewSheet voice_live_* temp file cleanup
    // -------------------------------------------------------------------------

    @Test
    fun `P2 withVoiceLiveTempFile deletes temp file on CancellationException and failure`() = runBlocking {
        val tempDir = File(context.cacheDir, "wave57_voice_test_${System.nanoTime()}").apply { mkdirs() }
        try {
            // 1. Coroutine cancellation during playback (e.g. playFileAsPcmWithRealRms / suspend)
            val entered = CompletableDeferred<File>()
            val hold = CompletableDeferred<Unit>()
            val job = launch {
                withVoiceLiveTempFile(tempDir, "mp3", byteArrayOf(1, 2, 3)) { file ->
                    assertTrue(file.exists())
                    assertTrue(file.name.startsWith("voice_live_"))
                    entered.complete(file)
                    hold.await()
                }
            }
            val createdFile = entered.await()
            assertTrue(createdFile.exists())
            job.cancel(CancellationException("barge-in"))
            job.join()
            assertFalse("voice_live_* file must be deleted on CancellationException", createdFile.exists())

            // 2. Failure when MediaPlayer fallback cannot prepare (mediaPlayerRef.value == null)
            var failedFile: File? = null
            try {
                withVoiceLiveTempFile(tempDir, "mp3", byteArrayOf(4, 5, 6)) { file ->
                    failedFile = file
                    assertTrue(file.exists())
                    throw IOException("MediaPlayer.prepare failed")
                }
                fail("Expected IOException")
            } catch (_: IOException) {
                // expected
            }
            assertNotNull(failedFile)
            assertFalse("voice_live_* file must be deleted on exception", failedFile!!.exists())
            assertTrue(tempDir.listFiles().orEmpty().isEmpty())
        } finally {
            tempDir.deleteRecursively()
        }
    }

    @Test
    fun `P2 prunePreviewAndViewerCache evicts stale and oversized voice_live_ files`() {
        val tempDir = File(context.cacheDir, "wave57_prune_test_${System.nanoTime()}").apply { mkdirs() }
        try {
            val now = 10_000_000_000L
            val staleVoice = File(tempDir, "voice_live_stale.mp3").apply {
                writeBytes(ByteArray(128))
                setLastModified(now - (8L * 24L * 3600L * 1000L))
            }
            val freshOldestVoice = File(tempDir, "voice_live_oldest.mp3").apply {
                writeBytes(ByteArray(600))
                setLastModified(now - 5_000L)
            }
            val freshNewestVoice = File(tempDir, "voice_live_newest.mp3").apply {
                writeBytes(ByteArray(500))
                setLastModified(now - 1_000L)
            }
            val unrelatedFile = File(tempDir, "keep_me.dat").apply {
                writeBytes(ByteArray(200))
                setLastModified(now - (30L * 24L * 3600L * 1000L))
            }

            val deleted = prunePreviewAndViewerCache(
                cacheDir = tempDir,
                maxBytes = 800L,
                lowWaterBytes = 600L,
                maxAgeMs = 7L * 24L * 3600L * 1000L,
                nowMs = now
            )

            assertEquals(2, deleted)
            assertFalse("Stale voice_live_* must be pruned by TTL", staleVoice.exists())
            assertFalse("Older fresh voice_live_* must be LRU-evicted over maxBytes", freshOldestVoice.exists())
            assertTrue("Newest voice_live_* within lowWaterBytes should remain", freshNewestVoice.exists())
            assertTrue("Non-preview/viewer/voice_live file must not be touched", unrelatedFile.exists())
        } finally {
            tempDir.deleteRecursively()
        }
    }
}
