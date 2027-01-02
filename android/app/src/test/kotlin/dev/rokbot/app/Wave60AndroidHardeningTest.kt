package dev.rokbot.app

import android.content.Context
import android.graphics.Bitmap
import android.net.Uri
import android.os.Looper
import android.webkit.CookieManager
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import coil3.SingletonImageLoader
import coil3.asImage
import coil3.memory.MemoryCache
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.local.MediaDiskCache
import dev.rokbot.app.data.local.SavedAccountStore
import dev.rokbot.app.data.local.VoiceCallCrashJournal
import dev.rokbot.app.data.local.VoiceCallCrashJournalEntry
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.model.VoiceCallRecord
import dev.rokbot.app.data.model.VoiceCallTurn
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.chat.AudioBubbleCoordinator
import dev.rokbot.app.ui.chat.VoiceMemoPlaybackEngine
import dev.rokbot.app.ui.chat.VoiceMemoSource
import dev.rokbot.app.ui.chat.buildPreviewAttachmentDownloadClient
import dev.rokbot.app.ui.chat.buildVoiceCallDetailCacheKey
import dev.rokbot.app.ui.chat.clearVideoPosterMemoryCache
import dev.rokbot.app.ui.chat.clearVoiceCallDetailCache
import dev.rokbot.app.ui.chat.getVoiceCallDetailCacheForTest
import dev.rokbot.app.ui.chat.loadVideoPosterThumbnail
import dev.rokbot.app.ui.chat.putVoiceCallDetailCacheForTest
import dev.rokbot.app.ui.plugins.WebViewDownloadHelper
import dev.rokbot.app.widget.WidgetDeckSnapshot
import dev.rokbot.app.widget.WidgetDeckStore
import dev.rokbot.nativeapp.ConnectionHistory
import dev.rokbot.nativeapp.PluginModel
import dev.rokbot.nativeapp.PluginWorkbenchActivity
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.TailcatManager
import dev.rokbot.nativeapp.UpdateManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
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
import java.io.FileOutputStream
import java.io.IOException
import java.lang.reflect.Proxy
import java.net.InetAddress
import java.security.KeyStore
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicBoolean
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave60AndroidHardeningTest {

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
        TailcatManager.get().clearFallback()
        TailcatManager.get().clearDirectFallbackUnhealthy()
        clearVoiceCallDetailCache()
        clearVideoPosterMemoryCache()
        AudioBubbleCoordinator.resetForTest()
        VoiceMemoPlaybackEngine.resetForTest()
    }

    @After
    fun tearDown() {
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        Storage.clearCredentials(context)
        resetCachedToken()
        TailcatManager.get().clearFallback()
        TailcatManager.get().clearDirectFallbackUnhealthy()
        clearVoiceCallDetailCache()
        clearVideoPosterMemoryCache()
        AudioBubbleCoordinator.resetForTest()
        VoiceMemoPlaybackEngine.resetForTest()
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
        deviceId: String = "dev-wave60",
        reportedGatewayUrl: String? = null
    ) {
        val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
        val fakeCipher = "test-cipher-$token"
        prefs.edit()
            .putString("token", fakeCipher)
            .putString("gatewayUrl", gatewayUrl)
            .putString("deviceId", deviceId)
            .putBoolean("tailcatEnabled", false)
            .putBoolean("preferTailcat", false)
            .apply {
                if (reportedGatewayUrl != null) {
                    putString("reportedGatewayUrl", reportedGatewayUrl)
                } else {
                    remove("reportedGatewayUrl")
                }
            }
            .commit()
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, fakeCipher)
        plainField.set(null, token)
    }

    private fun createSelfSignedHttpsContext(): Pair<SSLContext, X509TrustManager> {
        val ksFile = File.createTempFile("wave60-tls-", ".p12").apply { delete() }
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
                "-ext", "SAN=IP:127.0.0.1,DNS:localhost,DNS:public.example.test,DNS:paired.example.test,DNS:cdn.example.test"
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

    private fun fakeExoPlayer(released: AtomicBoolean): ExoPlayer {
        return Proxy.newProxyInstance(
            ExoPlayer::class.java.classLoader,
            arrayOf(ExoPlayer::class.java)
        ) { _, method, _ ->
            when (method.name) {
                "release" -> {
                    released.set(true)
                    null
                }
                "isPlaying" -> false
                "getPlayWhenReady" -> false
                "getPlaybackState" -> Player.STATE_READY
                "getDuration" -> 5000L
                "getCurrentPosition" -> 0L
                "equals" -> false
                "hashCode" -> 0
                "toString" -> "Wave60FakeExoPlayer"
                else -> when (method.returnType) {
                    java.lang.Boolean.TYPE -> false
                    java.lang.Integer.TYPE -> 0
                    java.lang.Long.TYPE -> 0L
                    java.lang.Float.TYPE -> 0f
                    java.lang.Double.TYPE -> 0.0
                    else -> null
                }
            }
        } as ExoPlayer
    }

    // ---- 1. P1 #1: Unconditional origin/SSRF client in FilePreviewSheet ----

    @Test
    fun `P1-1 buildPreviewAttachmentDownloadClient blocks SSRF, DNS rebinding, and HTTPS downgrade even without Authorization header`() {
        val (sslContext, trustManager) = createSelfSignedHttpsContext()
        val httpsPublicServer = MockWebServer()
        val httpDowngradeServer = MockWebServer()
        val localSecretServer = MockWebServer()
        httpsPublicServer.useHttps(sslContext.socketFactory, false)
        httpsPublicServer.start()
        httpDowngradeServer.start()
        localSecretServer.start()

        try {
            val publicHost = "public.example.test"
            val rebindHost = "rebind.example.test"
            val customDns = object : Dns {
                override fun lookup(hostname: String): List<InetAddress> = when (hostname) {
                    publicHost, rebindHost -> listOf(InetAddress.getByName("127.0.0.1"))
                    else -> Dns.SYSTEM.lookup(hostname)
                }
            }
            val baseClient = OkHttpClient.Builder()
                .dns(customDns)
                .sslSocketFactory(sslContext.socketFactory, trustManager)
                .hostnameVerifier { _, _ -> true }
                .build()

            val publicUrl = "https://$publicHost:${httpsPublicServer.port}/doc.pdf"
            val unauthClient = buildPreviewAttachmentDownloadClient(
                context = context,
                candidateUrl = publicUrl,
                hasAuthHeaders = false,
                baseClient = baseClient
            )

            // 1. Direct loopback SSRF is blocked when unauthenticated
            localSecretServer.enqueue(MockResponse().setResponseCode(200).setBody("secret"))
            try {
                unauthClient.newCall(Request.Builder().url(localSecretServer.url("/secret.pdf")).build()).execute()
                fail("Direct loopback SSRF must be blocked")
            } catch (_: IOException) {
                // expected
            }
            assertEquals(0, localSecretServer.requestCount)

            // 2. DNS rebinding to 127.0.0.1 is blocked
            httpsPublicServer.enqueue(MockResponse().setResponseCode(200).setBody("rebound"))
            try {
                unauthClient.newCall(Request.Builder().url(publicUrl).build()).execute()
                fail("DNS rebinding to loopback must be blocked")
            } catch (_: IOException) {
                // expected
            }
            assertEquals(0, httpsPublicServer.requestCount)

            // 3. HTTPS -> HTTP downgrade redirect is blocked for paired origin too
            val httpsPairedServer = MockWebServer()
            httpsPairedServer.useHttps(sslContext.socketFactory, false)
            httpsPairedServer.start()
            try {
                val pairedOrigin = "https://paired.example.test:${httpsPairedServer.port}"
                seedPairedCredentials(pairedOrigin, "tok-preview-secret")
                val pairedDns = object : Dns {
                    override fun lookup(hostname: String): List<InetAddress> = when (hostname) {
                        "paired.example.test", "cdn.example.test" -> listOf(InetAddress.getByName("127.0.0.1"))
                        else -> Dns.SYSTEM.lookup(hostname)
                    }
                }
                val pairedBaseClient = baseClient.newBuilder().dns(pairedDns).build()
                val pairedClient = buildPreviewAttachmentDownloadClient(
                    context = context,
                    candidateUrl = "$pairedOrigin/files/doc.pdf",
                    hasAuthHeaders = true,
                    baseClient = pairedBaseClient
                )
                httpsPairedServer.enqueue(
                    MockResponse()
                        .setResponseCode(302)
                        .addHeader("Location", "http://cdn.example.test:${httpDowngradeServer.port}/doc.pdf")
                )
                httpDowngradeServer.enqueue(MockResponse().setResponseCode(200).setBody("downgraded"))
                try {
                    pairedClient.newCall(
                        Request.Builder()
                            .url("$pairedOrigin/files/doc.pdf")
                            .header("Authorization", "Bearer tok-preview-secret")
                            .build()
                    ).execute()
                    fail("HTTPS -> HTTP downgrade redirect must be blocked")
                } catch (_: IOException) {
                    // expected
                }
                assertEquals(0, httpDowngradeServer.requestCount)
            } finally {
                httpsPairedServer.shutdown()
            }
        } finally {
            httpsPublicServer.shutdown()
            httpDowngradeServer.shutdown()
            localSecretServer.shutdown()
        }
    }

    // ---- 2. P1 #3: Host-scoped caches & complete cleanup on switch/unpair ----

    @Test
    fun `P1-3 voiceCallDetailCache and video_poster are host-scoped and legacy video_poster cache is retired`() = runBlocking {
        val keyHostA = buildVoiceCallDetailCacheKey("host-a", "main", "call-1")
        val keyHostB = buildVoiceCallDetailCacheKey("host-b", "main", "call-1")
        assertNotEquals(keyHostA, keyHostB)

        val recA = VoiceCallRecord(callId = "call-1", turns = listOf(VoiceCallTurn("user", "from A")))
        putVoiceCallDetailCacheForTest("host-a", "main", "call-1", recA)
        assertEquals(recA, getVoiceCallDetailCacheForTest("host-a", "main", "call-1"))
        assertNull(getVoiceCallDetailCacheForTest("host-b", "main", "call-1"))

        // Legacy un-scoped video_poster_${"$agentId|$path".hashCode()}.jpg must NOT be read
        val agentId = "main"
        val path = "/attachments/clip.mp4"
        val legacyPosterFile = File(context.cacheDir, "video_poster_${"$agentId|$path".hashCode()}.jpg")
        try {
            val bmp = Bitmap.createBitmap(16, 16, Bitmap.Config.ARGB_8888)
            FileOutputStream(legacyPosterFile).use { out ->
                bmp.compress(Bitmap.CompressFormat.JPEG, 90, out)
            }
            bmp.recycle()
            assertTrue(legacyPosterFile.exists() && legacyPosterFile.length() > 0L)

            seedPairedCredentials("https://host-b.example.test", "tok-b")
            val api = HostApiService(
                context = context,
                okHttpClient = OkHttpClient(),
                gatewayUrlProvider = { "https://host-b.example.test" },
                tokenProvider = { "tok-b" }
            )
            val stream = HostEventStream(context, OkHttpClient()) { "https://host-b.example.test" }
            val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
                .allowMainThreadQueries()
                .build()
            var repo: ChatRepository? = null
            try {
                val createdRepo = ChatRepository(context, api, stream, db)
                repo = createdRepo
                val loaded = loadVideoPosterThumbnail(
                    context = context,
                    ref = AttachmentRef(name = "clip.mp4", path = path),
                    agentId = agentId,
                    repository = createdRepo
                )
                assertNull("Legacy un-scoped video_poster cache must be retired", loaded)
            } finally {
                repo?.closeBlockingForTest()
                db.close()
            }
        } finally {
            legacyPosterFile.delete()
        }
    }

    @Test
    fun `P1-3 clearPersistentWebViewAndMediaCaches, switchSavedAccount, and unpairCurrentHost purge all media, voice, coil, widget, and preview caches`() = runBlocking {
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
        var repo: ChatRepository? = null
        try {
            val gwUrl = "https://host-clear.example.test"
            seedPairedCredentials(gwUrl, "tok-clear", deviceId = "dev-clear")
            val entry = ConnectionHistory.recordCurrent(context)
            assertNotNull(entry)
            SavedAccountStore.upsertCurrent(context)
            val api = HostApiService(context, OkHttpClient(), gatewayUrlProvider = { gwUrl }, tokenProvider = { "tok-clear" })
            val stream = HostEventStream(context, OkHttpClient()) { gwUrl }
            val createdRepo = ChatRepository(context, api, stream, db)
            repo = createdRepo

            fun seedAllCaches() {
                putVoiceCallDetailCacheForTest("host-clear", "main", "c1", VoiceCallRecord(callId = "c1"))
                val mediaKey = MediaDiskCache.stableMediaCacheKey("host-clear", "main", "/img.png", "full")
                MediaDiskCache.putImageBytes(context, mediaKey, byteArrayOf(1, 2, 3, 4), "image/png")
                val bmp = Bitmap.createBitmap(8, 8, Bitmap.Config.ARGB_8888)
                MediaDiskCache.putPosterBitmap(context, mediaKey, bmp)
                bmp.recycle()

                SingletonImageLoader.get(context).memoryCache?.set(
                    MemoryCache.Key("wave60-mem-key"),
                    MemoryCache.Value(Bitmap.createBitmap(4, 4, Bitmap.Config.ARGB_8888).asImage())
                )

                File(context.cacheDir, "preview_wave60.txt").writeText("preview")
                File(context.cacheDir, "viewer_wave60.bin").writeText("viewer")
                File(context.cacheDir, "video_poster_wave60.jpg").writeText("poster")
                File(context.cacheDir, "tts_wave60.mp3").writeText("tts")

                CookieManager.getInstance().setAcceptCookie(true)
                CookieManager.getInstance().setCookie(gwUrl, "sid=wave60")
                CookieManager.getInstance().flush()

                WidgetDeckStore.save(context, WidgetDeckSnapshot(isPaired = true, items = emptyList()))
                VoiceCallCrashJournal.checkpoint(
                    context,
                    VoiceCallCrashJournalEntry(
                        hostId = "dev-clear",
                        agentId = "main",
                        callId = "call-crash-1",
                        startedAtMs = 1000L,
                        lastCheckpointAtMs = 6000L,
                        turns = listOf(VoiceCallTurn("user", "hello"))
                    )
                )
            }

            val released = AtomicBoolean(false)
            val memoSrc = VoiceMemoSource(
                memoKey = "main|memo1",
                agentId = "main",
                entryId = "memo1",
                ref = AttachmentRef(kind = "audio", path = "/voice.mp3", fileName = "voice.mp3"),
                isUser = false,
                transcript = "hello",
                estimatedFallbackMs = 5000L,
                isZh = false,
                repository = createdRepo
            )
            VoiceMemoPlaybackEngine.attachTestPlayerForUnitTest(memoSrc, fakeExoPlayer(released), {})
            assertTrue(VoiceMemoPlaybackEngine.state.value.hasPlayer)

            // 1. Direct clearPersistentWebViewAndMediaCaches
            seedAllCaches()
            ChatRepository.clearPersistentWebViewAndMediaCaches(context)
            Shadows.shadowOf(Looper.getMainLooper()).idle()

            assertNull(getVoiceCallDetailCacheForTest("host-clear", "main", "c1"))
            assertNull(MediaDiskCache.peekImageFile(context, MediaDiskCache.stableMediaCacheKey("host-clear", "main", "/img.png", "full")))
            assertNull(MediaDiskCache.peekPosterFile(context, MediaDiskCache.stableMediaCacheKey("host-clear", "main", "/img.png", "poster")))
            assertNull(SingletonImageLoader.get(context).memoryCache?.get(MemoryCache.Key("wave60-mem-key")))
            assertFalse(File(context.cacheDir, "preview_wave60.txt").exists())
            assertFalse(File(context.cacheDir, "viewer_wave60.bin").exists())
            assertFalse(File(context.cacheDir, "video_poster_wave60.jpg").exists())
            assertFalse(File(context.cacheDir, "tts_wave60.mp3").exists())
            assertNull(CookieManager.getInstance().getCookie(gwUrl))
            assertTrue(released.get())
            assertFalse(VoiceMemoPlaybackEngine.state.value.hasPlayer)

            // 2. switchSavedAccount clears everything
            seedAllCaches()
            val switchRes = createdRepo.switchSavedAccount(entry!!.id)
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertTrue(switchRes.isSuccess)
            assertNull(getVoiceCallDetailCacheForTest("host-clear", "main", "c1"))
            assertFalse(File(context.cacheDir, "preview_wave60.txt").exists())
            assertFalse(File(context.cacheDir, "viewer_wave60.bin").exists())
            assertNull(VoiceCallCrashJournal.readPending(context))

            // 3. unpairCurrentHost clears everything including WidgetDeckStore & VoiceCallCrashJournal
            seedAllCaches()
            assertNotNull(VoiceCallCrashJournal.readPending(context))
            assertTrue(WidgetDeckStore.load(context)?.isPaired == true)
            createdRepo.unpairCurrentHost()
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertNull(getVoiceCallDetailCacheForTest("host-clear", "main", "c1"))
            assertFalse(File(context.cacheDir, "preview_wave60.txt").exists())
            assertFalse(File(context.cacheDir, "viewer_wave60.bin").exists())
            assertNull(MediaDiskCache.peekImageFile(context, MediaDiskCache.stableMediaCacheKey("host-clear", "main", "/img.png", "full")))
            assertNull(VoiceCallCrashJournal.readPending(context))
            assertFalse(WidgetDeckStore.load(context)?.isPaired == true)
        } finally {
            repo?.closeAndAwait()
            db.close()
        }
    }

    // ---- 3. P1 #5: ChatScreen releases TTS on agentId change / dispose ----

    private fun resolveAppMainFile(relPath: String): File {
        val direct = File(relPath)
        if (direct.exists()) return direct
        val fromRoot = File("app/$relPath")
        if (fromRoot.exists()) return fromRoot
        return direct
    }

    @Test
    fun `P1-5 ChatScreen wires DisposableEffect(agentId) to stopTts`() {
        val chatScreenFile = resolveAppMainFile("src/main/kotlin/dev/rokbot/app/ui/chat/ChatScreen.kt")
        assertTrue(chatScreenFile.exists())
        val src = chatScreenFile.readText()
        assertTrue(
            "ChatScreen must dispose TTS via DisposableEffect(agentId) { onDispose { stopTts() } }",
            src.contains("DisposableEffect(agentId)") && src.contains("stopTts()")
        )
    }

    // ---- 4. P2 #2: WebViewDownloadHelper caps in-memory Base64 & PluginWorkbenchScreen disables 3P cookies ----

    @Test
    fun `P2-2 WebViewDownloadHelper caps JS blob and data URL payloads at 32 MiB while keeping 512 MiB HTTP streaming cap`() {
        assertEquals(512L * 1024L * 1024L, WebViewDownloadHelper.MAX_DOWNLOAD_BYTES)
        assertEquals(32L * 1024L * 1024L, WebViewDownloadHelper.MAX_IN_MEMORY_DATA_URL_BYTES)

        val over32MiBBase64Len = ((32 * 1024 * 1024 + 3) / 3) * 4 + 16
        val oversizedDataUrl = "data:application/octet-stream;base64," + "A".repeat(over32MiBBase64Len)
        assertFalse(
            "Default isDataUrlWithinLimit must reject >32 MiB payloads",
            WebViewDownloadHelper.isDataUrlWithinLimit(oversizedDataUrl)
        )
        assertFalse(
            "saveDataUrl must fail cleanly on >32 MiB payloads without OOM",
            WebViewDownloadHelper.saveDataUrl(context, oversizedDataUrl, "big.bin", "application/octet-stream", false)
        )

        val downloadJs = WebViewDownloadHelper.buildBlobDownloadJs("blob:https://hub.rokbot.dev/123", "out.bin", "application/octet-stream")
        assertTrue(downloadJs.contains("blob.size > ${WebViewDownloadHelper.MAX_IN_MEMORY_DATA_URL_BYTES}"))
        assertTrue(downloadJs.contains("blob_too_large"))

        val interceptorJs = WebViewDownloadHelper.buildBlobInterceptorJs()
        assertTrue(interceptorJs.contains("blob.size > ${WebViewDownloadHelper.MAX_IN_MEMORY_DATA_URL_BYTES}"))
        assertTrue(interceptorJs.contains("blob_too_large"))

        val workbenchScreenFile = resolveAppMainFile("src/main/kotlin/dev/rokbot/app/ui/plugins/PluginWorkbenchScreen.kt")
        assertTrue(workbenchScreenFile.exists())
        val wbSrc = workbenchScreenFile.readText()
        assertTrue(wbSrc.contains("setAcceptThirdPartyCookies(this, false)"))
        assertFalse(wbSrc.contains("setAcceptThirdPartyCookies(this, true)"))
    }

    // ---- 5. P2 #4: UpdateManager redirect SSRF / HTTPS->HTTP downgrade guard ----

    @Test
    fun `P2-4 UpdateManager rejects HTTPS-to-HTTP downgrade and unsafe non-paired redirect targets while allowing paired redirects`() {
        val (sslContext, trustManager) = createSelfSignedHttpsContext()
        val httpsServer = MockWebServer()
        val httpTarget = MockWebServer()
        httpsServer.useHttps(sslContext.socketFactory, false)
        httpsServer.start()
        httpTarget.start()

        val prevDefaultFactory = javax.net.ssl.HttpsURLConnection.getDefaultSSLSocketFactory()
        val prevDefaultVerifier = javax.net.ssl.HttpsURLConnection.getDefaultHostnameVerifier()
        javax.net.ssl.HttpsURLConnection.setDefaultSSLSocketFactory(sslContext.socketFactory)
        javax.net.ssl.HttpsURLConnection.setDefaultHostnameVerifier { _, _ -> true }
        try {
            // 1. HTTPS -> HTTP downgrade redirect is blocked
            httpsServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", httpTarget.url("/downgraded.json").toString())
            )
            httpTarget.enqueue(MockResponse().setResponseCode(200).setBody("never"))
            try {
                UpdateManager.fetchBytesDirect(context, httpsServer.url("/android.json").toString(), null, 4096)
                fail("HTTPS -> HTTP redirect must be rejected")
            } catch (_: IOException) {
                // expected
            }
            assertEquals(0, httpTarget.requestCount)
            httpsServer.takeRequest()

            // 2. Redirect to metadata / loopback IP from unpaired or paired host is blocked
            for (unsafeLocation in listOf(
                "https://169.254.169.254/latest/meta-data/",
                "https://10.0.0.5/internal.apk",
                "https://127.0.0.1:${httpsServer.port}/secret"
            )) {
                httpsServer.enqueue(
                    MockResponse()
                        .setResponseCode(302)
                        .addHeader("Location", unsafeLocation)
                )
                try {
                    UpdateManager.fetchBytesDirect(context, httpsServer.url("/android.json").toString(), null, 4096)
                    fail("Unsafe redirect target must be rejected: $unsafeLocation")
                } catch (_: IOException) {
                    // expected
                }
                httpsServer.takeRequest()
            }

            // 3. Redirect to a paired host origin (reportedGatewayUrl) succeeds and strips Bearer cross-origin
            val pairedPrimaryServer = MockWebServer()
            val pairedSecondaryServer = MockWebServer()
            pairedPrimaryServer.start()
            pairedSecondaryServer.start()
            try {
                val pairedPrimary = "http://127.0.0.1:${pairedPrimaryServer.port}"
                val pairedSecondary = "http://127.0.0.1:${pairedSecondaryServer.port}"
                seedPairedCredentials(pairedPrimary, "tok-update-secret", reportedGatewayUrl = pairedSecondary)

                pairedPrimaryServer.enqueue(
                    MockResponse()
                        .setResponseCode(302)
                        .addHeader("Location", "$pairedSecondary/local/updates/android.json")
                )
                pairedSecondaryServer.enqueue(
                    MockResponse()
                        .setResponseCode(200)
                        .setBody("{\"ok\":true}")
                )

                val bytes = UpdateManager.fetchBytesDirect(
                    context,
                    "$pairedPrimary/local/updates/android.json",
                    "tok-update-secret",
                    4096
                )
                assertEquals("{\"ok\":true}", String(bytes))
                assertEquals("Bearer tok-update-secret", pairedPrimaryServer.takeRequest().getHeader("Authorization"))
                assertNull(pairedSecondaryServer.takeRequest().getHeader("Authorization"))
            } finally {
                pairedPrimaryServer.shutdown()
                pairedSecondaryServer.shutdown()
            }
        } finally {
            javax.net.ssl.HttpsURLConnection.setDefaultSSLSocketFactory(prevDefaultFactory)
            javax.net.ssl.HttpsURLConnection.setDefaultHostnameVerifier(prevDefaultVerifier)
            httpsServer.shutdown()
            httpTarget.shutdown()
        }
    }

    // ---- 6. P2 #5: PluginWorkbenchActivity strips ticket param before ACTION_VIEW ----

    @Test
    fun `P2-5 PluginWorkbenchActivity sanitizeExternalActionViewUri strips ticket params while preserving other params and fragments`() {
        assertEquals(
            "https://ext.example.com/docs",
            PluginWorkbenchActivity.sanitizeExternalActionViewUri(
                Uri.parse("https://ext.example.com/docs?ticket=secret-123")
            ).toString()
        )
        assertEquals(
            "https://ext.example.com/docs?theme=dark&lang=zh#top",
            PluginWorkbenchActivity.sanitizeExternalActionViewUri(
                Uri.parse("https://ext.example.com/docs?ticket=one&theme=dark&TICKET=two&%74icket=three&lang=zh#top")
            ).toString()
        )
        assertEquals(
            "https://ext.example.com/docs?foo=bar%20baz",
            PluginModel.stripTicketQueryParam("https://ext.example.com/docs?foo=bar%20baz&ticket=abc")
        )
    }
}
