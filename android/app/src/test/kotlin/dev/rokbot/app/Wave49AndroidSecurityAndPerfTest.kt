package dev.rokbot.app

import android.content.Context
import android.net.Uri
import android.os.Looper
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.HttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.model.SessionProjection
import dev.rokbot.app.data.model.SessionProjectionBackgroundJob
import dev.rokbot.app.data.model.SessionProjectionGoal
import dev.rokbot.app.data.model.SessionProjectionPlan
import dev.rokbot.app.data.model.SessionProjectionStatus
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.chat.AudioBubbleCoordinator
import dev.rokbot.app.ui.chat.BotActivityPacingStateMachine
import dev.rokbot.app.ui.chat.HTML_PREVIEW_STRICT_CSP
import dev.rokbot.app.ui.chat.OriginScopedOkHttpDataSource
import dev.rokbot.app.ui.chat.VoiceMemoPlaybackEngine
import dev.rokbot.app.ui.chat.VoiceMemoSource
import dev.rokbot.app.ui.chat.buildDoubleSandboxedHtml
import dev.rokbot.app.ui.chat.buildVoiceMemoKey
import dev.rokbot.app.ui.chat.buildVoiceMemoTtsCacheFileName
import dev.rokbot.app.ui.chat.isAllowedHtmlPreviewNavigation
import dev.rokbot.app.ui.chat.prunePreviewAndViewerCache
import dev.rokbot.app.ui.chat.shouldContinueProjectionPolling
import dev.rokbot.app.ui.chat.writeVoiceMemoTtsCacheFileAtomically
import dev.rokbot.nativeapp.TailcatReconnectStateMachine
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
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
import java.lang.reflect.Proxy
import java.security.KeyStore
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
@androidx.annotation.OptIn(UnstableApi::class)
class Wave49AndroidSecurityAndPerfTest {

    private lateinit var context: Context

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        AudioBubbleCoordinator.resetForTest()
        AudioBubbleCoordinator.clearEngineHooksForTest()
        VoiceMemoPlaybackEngine.attachCoordinatorHooks()
    }

    @After
    fun tearDown() {
        AudioBubbleCoordinator.clearEngineHooksForTest()
        AudioBubbleCoordinator.resetForTest()
    }

    // ---- 1. P0-1: Origin-scoped ExoPlayer HTTP data source & scheme downgrade block ----

    @Test
    fun `OriginScopedOkHttpDataSource strips Authorization and Cookie on cross-origin redirect`() {
        val pairedServer = MockWebServer()
        val thirdPartyServer = MockWebServer()
        pairedServer.start()
        thirdPartyServer.start()
        try {
            val pairedOrigin = pairedServer.url("/").toString().trimEnd('/')
            val scopedClient = CoilImageAuthPolicy.buildOriginScopedClient(
                baseClient = OkHttpClient(),
                allowedOrigins = listOf(pairedOrigin)
            )
            val factory = OriginScopedOkHttpDataSource.Factory(scopedClient).apply {
                setDefaultRequestProperties(
                    mutableMapOf(
                        "Authorization" to "Bearer secret-media-token",
                        "Cookie" to "sid=supersecret"
                    )
                )
            }

            // Same-origin request retains Authorization and Cookie
            pairedServer.enqueue(MockResponse().setResponseCode(200).setBody("same-origin-bytes"))
            val ds1 = factory.createDataSource()
            try {
                ds1.open(DataSpec(Uri.parse(pairedServer.url("/local/audio/1.mp3").toString())))
                val buf = ByteArray(64)
                val n = ds1.read(buf, 0, buf.size)
                assertEquals("same-origin-bytes", String(buf, 0, n))
            } finally {
                ds1.close()
            }
            val sameReq = pairedServer.takeRequest()
            assertEquals("Bearer secret-media-token", sameReq.getHeader("Authorization"))
            assertEquals("sid=supersecret", sameReq.getHeader("Cookie"))

            // Cross-origin 302 redirect strips Authorization and Cookie before hitting thirdPartyServer
            pairedServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", thirdPartyServer.url("/cdn/audio.mp3").toString())
            )
            thirdPartyServer.enqueue(MockResponse().setResponseCode(200).setBody("cdn-audio-bytes"))
            val ds2 = factory.createDataSource()
            try {
                ds2.open(DataSpec(Uri.parse(pairedServer.url("/local/audio/redir").toString())))
                val buf = ByteArray(64)
                val n = ds2.read(buf, 0, buf.size)
                assertEquals("cdn-audio-bytes", String(buf, 0, n))
            } finally {
                ds2.close()
            }
            assertEquals("Bearer secret-media-token", pairedServer.takeRequest().getHeader("Authorization"))
            val redirReq = thirdPartyServer.takeRequest()
            assertNull("Cross-origin redirect must strip Authorization", redirReq.getHeader("Authorization"))
            assertNull("Cross-origin redirect must strip Cookie", redirReq.getHeader("Cookie"))
        } finally {
            pairedServer.shutdown()
            thirdPartyServer.shutdown()
        }
    }

    @Test
    fun `OriginScopedOkHttpDataSource blocks https to http downgrade redirect before sending plaintext request`() {
        val ksFile = File.createTempFile("wave49-tls-", ".p12").apply { delete() }
        val httpsServer = MockWebServer()
        val httpTargetServer = MockWebServer()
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

            httpsServer.useHttps(sslContext.socketFactory, false)
            httpsServer.start()
            httpTargetServer.start()

            val pairedOrigin = "https://127.0.0.1:${httpsServer.port}"
            val baseClient = OkHttpClient.Builder()
                .sslSocketFactory(sslContext.socketFactory, trustManager)
                .hostnameVerifier { _, _ -> true }
                .build()
            val scopedClient = CoilImageAuthPolicy.buildOriginScopedClient(
                baseClient = baseClient,
                allowedOrigins = listOf(pairedOrigin),
                blockHttpsDowngradeRedirect = true
            )
            val factory = OriginScopedOkHttpDataSource.Factory(scopedClient).apply {
                setDefaultRequestProperties(mutableMapOf("Authorization" to "Bearer secret-https-token"))
            }

            val downgradeUrl = "http://127.0.0.1:${httpTargetServer.port}/downgraded.mp3"
            httpsServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", downgradeUrl)
            )
            httpTargetServer.enqueue(MockResponse().setResponseCode(200).setBody("should-never-reach"))

            val ds = factory.createDataSource()
            try {
                ds.open(DataSpec(Uri.parse("$pairedOrigin/stream.mp3")))
                fail("Expected https -> http downgrade redirect to fail")
            } catch (expected: HttpDataSource.HttpDataSourceException) {
                assertTrue(
                    "Expected IOException cause about downgrade block, got ${expected.cause?.message}",
                    expected.cause is IOException &&
                        expected.cause?.message?.contains("downgrade", ignoreCase = true) == true
                )
            } finally {
                ds.close()
            }
            assertEquals(1, httpsServer.requestCount)
            assertEquals(
                "Plaintext HTTP target must receive zero requests after https -> http block",
                0,
                httpTargetServer.requestCount
            )
        } finally {
            runCatching { httpsServer.shutdown() }
            runCatching { httpTargetServer.shutdown() }
            ksFile.delete()
        }
    }

    // ---- 2. P0-4: HTML Preview Sandbox CSP, tag stripping, escaping, and navigation policy ----

    @Test
    fun `HTML_PREVIEW_STRICT_CSP omits unsafe-eval and buildDoubleSandboxedHtml strips base and CSP meta outside comments`() {
        assertFalse(HTML_PREVIEW_STRICT_CSP.contains("unsafe-eval"))
        assertTrue(HTML_PREVIEW_STRICT_CSP.contains("connect-src 'none'"))

        val malicious = """
            <!doctype html>
            <!-- <head> --><header class="top">Banner</header>
            <html>
            <head>
              <base href="https://attacker.example/">
              <BASE target="_top" href="//evil.example/">
              <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-eval'">
              <meta content="script-src *" http-equiv='content-security-policy'>
            </head>
            <body><p data-x="a&b<c>">Hi</p></body>
            </html>
        """.trimIndent()

        val wrapped = buildDoubleSandboxedHtml(malicious)
        // Extract srcdoc attribute value
        val srcdocMatch = Regex("""srcdoc="([^"]*)"""").find(wrapped)
        assertTrue("Expected srcdoc attribute", srcdocMatch != null)
        val escapedSrcdoc = srcdocMatch!!.groupValues[1]

        // '<' and '>' must be escaped inside srcdoc attribute
        assertFalse("srcdoc attribute must escape '<'", escapedSrcdoc.contains('<'))
        assertFalse("srcdoc attribute must escape '>'", escapedSrcdoc.contains('>'))
        assertTrue(escapedSrcdoc.contains("&lt;"))
        assertTrue(escapedSrcdoc.contains("&gt;"))
        assertTrue(escapedSrcdoc.contains("&amp;"))
        assertTrue(escapedSrcdoc.contains("&quot;"))

        // Decode srcdoc back to inspect inner HTML
        val decodedInner = escapedSrcdoc
            .replace("&quot;", "\"")
            .replace("&gt;", ">")
            .replace("&lt;", "<")
            .replace("&amp;", "&")

        assertFalse("<base> tags must be stripped", Regex("<base\\b", RegexOption.IGNORE_CASE).containsMatchIn(decodedInner))
        assertFalse("Attacker CSP policy must be stripped", decodedInner.contains("default-src *"))
        assertFalse("Attacker CSP script-src * must be stripped", decodedInner.contains("script-src *"))
        assertTrue("Banner <header> must stay intact", decodedInner.contains("<header class=\"top\">Banner</header>"))

        // Only our strict CSP meta should exist inside the inner document
        val cspMetaCount = Regex("""http-equiv="Content-Security-Policy"""", RegexOption.IGNORE_CASE)
            .findAll(decodedInner)
            .count()
        assertEquals(1, cspMetaCount)
        assertTrue(decodedInner.contains(HTML_PREVIEW_STRICT_CSP))
        // Injected inside real <head>, not inside the <!-- <head> --> comment
        assertTrue(decodedInner.indexOf("<!-- <head> -->") < decodedInner.indexOf(HTML_PREVIEW_STRICT_CSP))
    }

    @Test
    fun `isAllowedHtmlPreviewNavigation enforces exact origin and restricts post-load navigation to about URLs`() {
        assertTrue(isAllowedHtmlPreviewNavigation("about:blank", initialLoadFinished = false))
        assertTrue(isAllowedHtmlPreviewNavigation("about:srcdoc", initialLoadFinished = false))
        assertTrue(isAllowedHtmlPreviewNavigation("about:blank", initialLoadFinished = true))
        assertTrue(isAllowedHtmlPreviewNavigation("about:srcdoc", initialLoadFinished = true))

        // Initial load permits exact https://rokbot-preview.local(:443) only
        assertTrue(isAllowedHtmlPreviewNavigation("https://rokbot-preview.local/", initialLoadFinished = false))
        assertTrue(isAllowedHtmlPreviewNavigation("https://rokbot-preview.local:443/index.html", initialLoadFinished = false))

        // Post-load blocks even rokbot-preview.local navigations (only about:blank / about:srcdoc allowed)
        assertFalse(isAllowedHtmlPreviewNavigation("https://rokbot-preview.local/", initialLoadFinished = true))
        assertFalse(isAllowedHtmlPreviewNavigation("https://rokbot-preview.local/other", initialLoadFinished = true))

        // Rejects scheme downgrade, non-default port, userInfo, prefix spoofing, and external URLs
        assertFalse(isAllowedHtmlPreviewNavigation("http://rokbot-preview.local/", initialLoadFinished = false))
        assertFalse(isAllowedHtmlPreviewNavigation("https://rokbot-preview.local:8443/", initialLoadFinished = false))
        assertFalse(isAllowedHtmlPreviewNavigation("https://user@rokbot-preview.local/", initialLoadFinished = false))
        assertFalse(isAllowedHtmlPreviewNavigation("https://rokbot-preview.local.evil.com/", initialLoadFinished = false))
        assertFalse(isAllowedHtmlPreviewNavigation("https://evil.com/", initialLoadFinished = false))
        assertFalse(isAllowedHtmlPreviewNavigation("javascript:alert(1)", initialLoadFinished = false))
    }

    // ---- 3. P1-2 & Perf-1b: TTS SHA-256 cache key, atomic write, pruning, live seek/pause ----

    @Test
    fun `buildVoiceMemoTtsCacheFileName uses preview_vm SHA-256 key and atomic write evicts via prunePreviewAndViewerCache`() {
        val k1 = buildVoiceMemoTtsCacheFileName("https://HostA:18990/", "agent-1", "voice-a", "Hello", "mp3")
        val k1Norm = buildVoiceMemoTtsCacheFileName("https://hosta:18990", "agent-1", "voice-a", "Hello", ".MP3")
        val kDiffAgent = buildVoiceMemoTtsCacheFileName("https://hosta:18990", "agent-2", "voice-a", "Hello", "mp3")
        val kDiffVoice = buildVoiceMemoTtsCacheFileName("https://hosta:18990", "agent-1", "voice-b", "Hello", "mp3")
        val kDiffText = buildVoiceMemoTtsCacheFileName("https://hosta:18990", "agent-1", "voice-a", "World", "mp3")

        assertEquals(k1, k1Norm)
        assertTrue(k1.startsWith("preview_vm_"))
        assertTrue(k1.endsWith(".mp3"))
        assertNotEquals(k1, kDiffAgent)
        assertNotEquals(k1, kDiffVoice)
        assertNotEquals(k1, kDiffText)

        val dir = File.createTempFile("wave49_tts_cache_", "").apply {
            delete()
            mkdirs()
        }
        try {
            val written = writeVoiceMemoTtsCacheFileAtomically(dir, k1, byteArrayOf(1, 2, 3, 4))
            assertTrue(written.exists())
            assertEquals(4L, written.length())
            val leftoverTmp = dir.listFiles()?.filter { it.name.endsWith(".tmp") }.orEmpty()
            assertTrue("Atomic write must not leave .tmp files", leftoverTmp.isEmpty())

            // Verify prunePreviewAndViewerCache recognizes and evicts expired preview_vm_* files
            val now = 2_000_000_000L
            written.setLastModified(now - 10_000L)
            val deleted = prunePreviewAndViewerCache(
                cacheDir = dir,
                maxBytes = 10_000L,
                lowWaterBytes = 5_000L,
                maxAgeMs = 5_000L,
                nowMs = now
            )
            assertEquals(1, deleted)
            assertFalse(written.exists())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `VoiceMemoPlaybackEngine seekToFraction resumes paused live stream and pauseIfActive pauses on main thread`() {
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
        var repo: ChatRepository? = null
        try {
            val client = OkHttpClient()
            val api = HostApiService(context, client)
            val stream = HostEventStream(context, client) { null }
            val createdRepo = ChatRepository(context, api, stream, db)
            repo = createdRepo

            val synthRef = AttachmentRef(
                kind = "audio",
                fileName = "live.mp3",
                transcript = "Streaming speech",
                durationMs = 8_000L,
                audioStatus = "synthesizing",
                liveStreamUrl = "/api/agents/bot-1/voice-live/e-live"
            )
            val key = buildVoiceMemoKey("bot-1", synthRef, "Streaming speech", 8_000L, entryId = "e-live")
            val source = VoiceMemoSource(
                memoKey = key,
                agentId = "bot-1",
                entryId = "e-live",
                ref = synthRef,
                isUser = false,
                transcript = "Streaming speech",
                estimatedFallbackMs = 8_000L,
                isZh = false,
                repository = createdRepo
            )

            val playing = AtomicBoolean(false)
            val playWhenReady = AtomicBoolean(false)
            val playCalls = AtomicInteger(0)
            val pauseCalls = AtomicInteger(0)
            val fakePlayer = Proxy.newProxyInstance(
                ExoPlayer::class.java.classLoader,
                arrayOf(ExoPlayer::class.java)
            ) { _, method, args ->
                when (method.name) {
                    "isPlaying" -> playing.get()
                    "getPlayWhenReady" -> playWhenReady.get()
                    "setPlayWhenReady" -> {
                        playWhenReady.set((args?.get(0) as? Boolean) == true)
                        null
                    }
                    "play" -> {
                        playCalls.incrementAndGet()
                        playing.set(true)
                        null
                    }
                    "pause" -> {
                        pauseCalls.incrementAndGet()
                        playing.set(false)
                        null
                    }
                    "getPlaybackState" -> Player.STATE_READY
                    "getDuration" -> 8_000L
                    "getCurrentPosition" -> 0L
                    "equals" -> false
                    "hashCode" -> 0
                    "toString" -> "FakeLiveExoPlayer"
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

            VoiceMemoPlaybackEngine.attachTestPlayerForUnitTest(
                source = source,
                testPlayer = fakePlayer,
                seekHandler = {},
                isLive = true
            )

            // Seek with startPlayback=true on paused live stream without resolvedPath must activate & play
            VoiceMemoPlaybackEngine.seekToFraction(context, source, 0.5f, startPlayback = true)
            assertEquals(1, playCalls.get())
            assertTrue(playWhenReady.get())
            assertEquals(key, AudioBubbleCoordinator.activeMemoKey.value)

            // pauseIfActive dispatches pause() on Dispatchers.Main.immediate
            VoiceMemoPlaybackEngine.pauseIfActive(key)
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertEquals(1, pauseCalls.get())
            assertFalse(VoiceMemoPlaybackEngine.state.value.isPlaying)
        } finally {
            VoiceMemoPlaybackEngine.resetForTest()
            repo?.closeBlockingForTest()
            db.close()
        }
    }

    // ---- 4. P1-3 & Perf-1a: Projection polling persistence & event-driven pacing delay ----

    @Test
    fun `shouldContinueProjectionPolling keeps polling on transient null and active jobs, plan, or goal`() {
        assertTrue(shouldContinueProjectionPolling(isRunning = false, activeBgWorkers = 0, proj = null))
        assertTrue(
            shouldContinueProjectionPolling(
                isRunning = false,
                activeBgWorkers = 0,
                proj = SessionProjection(
                    status = SessionProjectionStatus(isRunning = false),
                    backgroundJobs = listOf(SessionProjectionBackgroundJob(jobId = "j1", status = "running"))
                )
            )
        )
        assertTrue(
            shouldContinueProjectionPolling(
                isRunning = false,
                activeBgWorkers = 0,
                proj = SessionProjection(
                    status = SessionProjectionStatus(isRunning = false),
                    plan = SessionProjectionPlan(status = "awaiting_approval")
                )
            )
        )
        assertTrue(
            shouldContinueProjectionPolling(
                isRunning = false,
                activeBgWorkers = 0,
                proj = SessionProjection(
                    status = SessionProjectionStatus(isRunning = false),
                    goal = SessionProjectionGoal(status = "active")
                )
            )
        )
        assertFalse(
            shouldContinueProjectionPolling(
                isRunning = false,
                activeBgWorkers = 0,
                proj = SessionProjection(
                    status = SessionProjectionStatus(isRunning = false),
                    backgroundJobs = listOf(SessionProjectionBackgroundJob(jobId = "j1", status = "completed")),
                    plan = SessionProjectionPlan(status = "completed"),
                    goal = SessionProjectionGoal(status = "completed")
                )
            )
        )
    }

    @Test
    fun `BotActivityPacingStateMachine nextUpdateDelayMs schedules only at dwell expiry or minute boundary`() {
        val sm = BotActivityPacingStateMachine()
        val idle = BotActivityPacingStateMachine.Input(
            nowMs = 1_000L, isRunning = false, isComposing = false, hasStreamingEntry = false,
            tailUserFailed = false, hasPendingAction = false, hasTurnErrorTail = false,
            activeSubagentSpawning = false, activeToolName = null, activeProgressStep = null,
            activeProgressPhase = null
        )
        sm.step(idle)
        assertNull(sm.nextUpdateDelayMs(1_000L, idle))

        // Steady toolA -> only next minute boundary (60_000ms) is scheduled, never 250ms!
        val toolA = idle.copy(nowMs = 10_000L, isRunning = true, activeToolName = "web_search")
        sm.step(toolA)
        assertEquals(60_000L, sm.nextUpdateDelayMs(10_000L, toolA))

        // Transition toolA -> toolB at +200ms schedules exact 600ms dwell expiry
        val toolB = toolA.copy(nowMs = 10_200L, activeToolName = "shell")
        val outHeld = sm.step(toolB)
        assertEquals("search", outHeld.semanticLabel?.key)
        assertEquals(600L, sm.nextUpdateDelayMs(10_200L, toolB))

        // At +800ms, toolB activates and next wakeup jumps to remaining ~59_200ms minute boundary
        val toolBSettled = toolB.copy(nowMs = 10_800L)
        val outB = sm.step(toolBSettled)
        assertEquals("shell", outB.semanticLabel?.key)
        assertEquals(59_200L, sm.nextUpdateDelayMs(10_800L, toolBSettled))
    }

    // ---- 5. P1-5 & Perf-3: HostApiService timeout client caching & Tailcat healthy watchdog skip ----

    @Test
    fun `HostApiService clientForTimeout caches OkHttpClient per timeoutSeconds`() {
        val baseClient = OkHttpClient()
        val api = HostApiService(context, baseClient)

        assertSame(baseClient, api.clientForTimeout(30L))
        val c60a = api.clientForTimeout(60L)
        val c60b = api.clientForTimeout(60L)
        val c120 = api.clientForTimeout(120L)

        assertSame(c60a, c60b)
        assertNotSame(baseClient, c60a)
        assertNotSame(c60a, c120)
        assertEquals(60_000, c60a.readTimeoutMillis)
        assertEquals(120_000, c120.readTimeoutMillis)
    }

    @Test
    fun `TailcatReconnectStateMachine skips foreground watchdog probe when HEALTHY with recent traffic`() {
        val clock = AtomicLong(1_000L)
        val scheduledWatchdogs = mutableListOf<Runnable>()
        val immediateTasks = mutableListOf<Runnable>()
        val probeCount = AtomicInteger(0)

        val sm = TailcatReconnectStateMachine(
            { clock.get() },
            { delayMs, task ->
                if (delayMs == 0L) {
                    immediateTasks.add(task)
                } else if (delayMs == TailcatReconnectStateMachine.FOREGROUND_WATCHDOG_MS) {
                    scheduledWatchdogs.add(task)
                }
                TailcatReconnectStateMachine.Cancellable {}
            },
            object : TailcatReconnectStateMachine.Actions {
                override fun isPaired(): Boolean = true
                override fun isTailcatEnabled(): Boolean = true
                override fun hasActiveInternet(): Boolean = true
                override fun probeAndRecover(): TailcatReconnectStateMachine.ProbeOutcome {
                    probeCount.incrementAndGet()
                    return TailcatReconnectStateMachine.ProbeOutcome(true, false, "http://127.0.0.1:18990", false)
                }
                override fun onRecovered(restarted: Boolean, localUrl: String?, portChanged: Boolean) {}
                override fun onDirectNetworkRestored() {}
                override fun onNetworkAvailabilityChanged(hasInternet: Boolean) {}
            }
        )

        // Initial foreground probe transitions state machine to HEALTHY
        sm.onAppForeground()
        while (immediateTasks.isNotEmpty()) immediateTasks.removeAt(0).run()
        assertEquals(TailcatReconnectStateMachine.State.HEALTHY, sm.state)
        assertEquals(1, probeCount.get())
        assertEquals(1, scheduledWatchdogs.size)

        // Observe healthy SSE/RPC traffic at t = 10_000, then fire watchdog at t = 16_000 (within 20s window)
        clock.set(10_000L)
        sm.onTrafficHealthy()
        clock.set(16_000L)
        scheduledWatchdogs.removeAt(0).run()
        while (immediateTasks.isNotEmpty()) immediateTasks.removeAt(0).run()
        assertEquals("Healthy recent traffic must skip watchdog probe", 1, probeCount.get())
        assertEquals(1, scheduledWatchdogs.size)

        // Advance past HEALTHY_TRAFFIC_SKIP_WINDOW_MS (t = 31_000 >= 10_000 + 20_000) -> watchdog probes again
        clock.set(31_000L)
        scheduledWatchdogs.removeAt(0).run()
        while (immediateTasks.isNotEmpty()) immediateTasks.removeAt(0).run()
        assertEquals("Stale traffic window must trigger watchdog probe", 2, probeCount.get())
    }
}
