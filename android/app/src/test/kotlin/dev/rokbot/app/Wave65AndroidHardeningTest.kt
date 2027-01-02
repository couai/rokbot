package dev.rokbot.app

import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.net.Uri
import android.os.Looper
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.chat.AudioBubbleCoordinator
import dev.rokbot.app.ui.chat.PdfPageHandle
import dev.rokbot.app.ui.chat.PdfRendererHandle
import dev.rokbot.app.ui.chat.SafePdfRendererSession
import dev.rokbot.app.ui.chat.VoiceMemoPlaybackEngine
import dev.rokbot.app.ui.chat.VoiceMemoSource
import dev.rokbot.app.ui.chat.buildVoiceMemoKey
import dev.rokbot.app.ui.chat.createStreamingExoPlayer
import dev.rokbot.nativeapp.CanvasActivity
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.TailcatManager
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowSystemClock
import java.io.File
import java.lang.reflect.Modifier
import java.lang.reflect.Proxy
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave65AndroidHardeningTest {

    private lateinit var context: Context

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("rokbot_native", Context.MODE_PRIVATE).edit().clear().commit()
        TailcatManager.get().resetBridgeForTest()
        TailcatManager.get().clear()
        VoiceMemoPlaybackEngine.resetForTest()
        VoiceMemoPlaybackEngine.attachCoordinatorHooks()
    }

    @After
    fun tearDown() {
        VoiceMemoPlaybackEngine.resetForTest()
        TailcatManager.get().resetBridgeForTest()
        TailcatManager.get().clear()
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE).edit().clear().commit()
    }

    private fun resolveAppMainFile(relPath: String): File {
        val direct = File(relPath)
        if (direct.exists()) return direct
        val fromRoot = File("app/$relPath")
        if (fromRoot.exists()) return fromRoot
        return direct
    }

    private fun seedTailcatPrefs(link: String = "tailcat://connect/tc${"a".repeat(42)}?port=8000", enabled: Boolean = true) {
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
            .edit()
            .putBoolean("tailcatEnabled", enabled)
            .putBoolean("preferTailcat", enabled)
            .putString("tailcatLink", link)
            .putString("gatewayUrl", link)
            .commit()
    }

    // -------------------------------------------------------------------------
    // P1 #2: VoiceMemoPlaybackEngine buffering pause & rokbot-chunk:// apiService
    // -------------------------------------------------------------------------

    @Test
    fun `P1-2 VoiceMemoPlaybackEngine pauseIfActive clears playWhenReady and pauses even while STATE_BUFFERING`() {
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

            val ref = AttachmentRef(
                kind = "audio",
                fileName = "buffering.mp3",
                transcript = "Buffering test",
                durationMs = 6_000L,
                path = "/api/files/buffering.mp3"
            )
            val key = buildVoiceMemoKey("bot-1", ref, "Buffering test", 6_000L, entryId = "e-buf")
            val source = VoiceMemoSource(
                memoKey = key,
                agentId = "bot-1",
                entryId = "e-buf",
                ref = ref,
                isUser = false,
                transcript = "Buffering test",
                estimatedFallbackMs = 6_000L,
                isZh = false,
                repository = createdRepo
            )

            // Simulate ExoPlayer stuck in STATE_BUFFERING: playWhenReady=true, isPlaying=false
            val playWhenReady = AtomicBoolean(true)
            val pauseCalls = AtomicInteger(0)
            val fakePlayer = Proxy.newProxyInstance(
                ExoPlayer::class.java.classLoader,
                arrayOf(ExoPlayer::class.java)
            ) { _, method, args ->
                when (method.name) {
                    "isPlaying" -> false
                    "getPlayWhenReady" -> playWhenReady.get()
                    "setPlayWhenReady" -> {
                        playWhenReady.set((args?.get(0) as? Boolean) == true)
                        null
                    }
                    "pause" -> {
                        pauseCalls.incrementAndGet()
                        playWhenReady.set(false)
                        null
                    }
                    "getPlaybackState" -> Player.STATE_BUFFERING
                    "getDuration" -> 6_000L
                    "getCurrentPosition" -> 0L
                    "equals" -> false
                    "hashCode" -> 0
                    "toString" -> "FakeBufferingExoPlayer"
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
                isLive = false
            )

            VoiceMemoPlaybackEngine.pauseIfActive(key)
            Shadows.shadowOf(Looper.getMainLooper()).idle()

            assertEquals(1, pauseCalls.get())
            assertFalse(playWhenReady.get())
            assertFalse(VoiceMemoPlaybackEngine.state.value.isPlaying)
            assertFalse(VoiceMemoPlaybackEngine.state.value.isLoading)
            assertFalse(VoiceMemoPlaybackEngine.state.value.waitingForSynthesis)
        } finally {
            VoiceMemoPlaybackEngine.resetForTest()
            repo?.closeBlockingForTest()
            db.close()
        }
    }

    @Test
    fun `P1-2 attachExoPlayer passes boundSource repository api to createStreamingExoPlayer for rokbot-chunk`() {
        val file = resolveAppMainFile("src/main/kotlin/dev/rokbot/app/ui/chat/AudioWaveformBubble.kt")
        assertTrue(file.exists())
        val src = file.readText()
        val attachIdx = src.indexOf("private fun attachExoPlayer(")
        assertTrue(attachIdx >= 0)
        val attachSlice = src.substring(attachIdx, (attachIdx + 2200).coerceAtMost(src.length))
        assertTrue(
            "attachExoPlayer must forward boundSource.repository.api to createStreamingExoPlayer",
            attachSlice.contains("apiService = boundSource.repository.api")
        )

        val client = OkHttpClient()
        val api = HostApiService(context, client)
        val player = createStreamingExoPlayer(
            context = context,
            uri = Uri.parse("rokbot-chunk://agent-1/api/files/legacy.wav?size=1024"),
            headers = emptyMap(),
            apiService = api,
            useCache = true
        )
        try {
            assertNotNull(player)
        } finally {
            player.release()
        }
    }

    // -------------------------------------------------------------------------
    // P1 #3: TailcatManager active==null backoff & tunnelGeneration fence
    // -------------------------------------------------------------------------

    @Test
    fun `P1-3 TailcatManager enforces failure backoff when active is null and retries after backoff elapses`() {
        seedTailcatPrefs()
        val startCalls = AtomicInteger(0)
        TailcatManager.get().setBridgeForTest(object : TailcatManager.Bridge {
            override fun isAvailable(): Boolean = true
            override fun safeIdentity(): String = "{\"node\":\"test\"}"
            override fun safeStart(configJson: String): String {
                startCalls.incrementAndGet()
                return "{}" // simulate start failure
            }
            override fun safeStatus(handle: Int): String = "{}"
            override fun safeStop(handle: Int) {}
        })

        // 1st attempt fails -> failures = 1, lastAttemptMs recorded
        assertThrows(IllegalStateException::class.java) {
            TailcatManager.get().resolveServerUrl(context)
        }
        assertEquals(1, startCalls.get())
        assertEquals(1, TailcatManager.get().failuresForTest)
        val firstAttemptMs = TailcatManager.get().lastAttemptMsForTest
        assertTrue(firstAttemptMs > 0L)
        assertFalse(TailcatManager.get().hasActiveTunnel())

        // Advance only 100ms (< 500ms backoff for failures=1): must NOT call safeStart or reset lastAttemptMs
        ShadowSystemClock.advanceBy(Duration.ofMillis(100))
        assertThrows(IllegalStateException::class.java) {
            TailcatManager.get().resolveServerUrl(context)
        }
        assertEquals(1, startCalls.get())
        assertEquals(1, TailcatManager.get().failuresForTest)
        assertEquals(firstAttemptMs, TailcatManager.get().lastAttemptMsForTest)

        // Advance past 500ms backoff -> next resolve retries safeStart
        ShadowSystemClock.advanceBy(Duration.ofMillis(450))
        assertThrows(IllegalStateException::class.java) {
            TailcatManager.get().resolveServerUrl(context)
        }
        assertEquals(2, startCalls.get())
        assertEquals(2, TailcatManager.get().failuresForTest)
    }

    @Test
    fun `P1-3 TailcatManager clear increments tunnelGeneration and stops orphaned handle started before clear`() {
        seedTailcatPrefs()
        val stoppedHandles = CopyOnWriteArrayList<Int>()
        val genBefore = TailcatManager.get().tunnelGenerationForTest

        TailcatManager.get().setBridgeForTest(object : TailcatManager.Bridge {
            override fun isAvailable(): Boolean = true
            override fun safeIdentity(): String = "{\"node\":\"test\"}"
            override fun safeStart(configJson: String): String {
                // Simulate clear() racing while safeStart is in flight
                TailcatManager.get().clear()
                return """{"handle":42,"status":{"listening":true,"localURL":"http://127.0.0.1:43210","path":"direct"}}"""
            }
            override fun safeStatus(handle: Int): String = "{}"
            override fun safeStop(handle: Int) {
                stoppedHandles.add(handle)
            }
        })

        assertThrows(IllegalStateException::class.java) {
            TailcatManager.get().resolveServerUrl(context)
        }

        assertEquals(genBefore + 1L, TailcatManager.get().tunnelGenerationForTest)
        assertFalse("Orphaned tunnel must not be committed as active after clear()", TailcatManager.get().hasActiveTunnel())
        assertNull(TailcatManager.get().activeLocalUrl)
        assertTrue("Orphaned handle 42 must be stopped via safeStop", stoppedHandles.contains(42))
    }

    @Test
    fun `P1-3 TailcatManager stops orphaned handle when Tailcat is disabled mid-start`() {
        seedTailcatPrefs(enabled = true)
        val stoppedHandles = CopyOnWriteArrayList<Int>()

        TailcatManager.get().setBridgeForTest(object : TailcatManager.Bridge {
            override fun isAvailable(): Boolean = true
            override fun safeIdentity(): String = "{\"node\":\"test\"}"
            override fun safeStart(configJson: String): String {
                // Disable Tailcat while safeStart is in flight
                seedTailcatPrefs(enabled = false)
                return """{"handle":77,"status":{"listening":true,"localURL":"http://127.0.0.1:43211","path":"direct"}}"""
            }
            override fun safeStatus(handle: Int): String = "{}"
            override fun safeStop(handle: Int) {
                stoppedHandles.add(handle)
            }
        })

        val fallback = TailcatManager.get().resolveServerUrl(context)
        assertEquals("tailcat://connect/tc${"a".repeat(42)}?port=8000", fallback)
        assertFalse(TailcatManager.get().hasActiveTunnel())
        assertTrue("Orphaned handle 77 must be stopped when disabled mid-start", stoppedHandles.contains(77))
    }

    // -------------------------------------------------------------------------
    // P1 #4: Compose editors do not eagerly recycle display Bitmaps
    // -------------------------------------------------------------------------

    @Test
    fun `P1-4 Compose avatar and markup editors never recycle display bitmaps`() {
        val botAvatar = resolveAppMainFile("src/main/kotlin/dev/rokbot/app/ui/detail/BotAvatarEditorSheet.kt").readText()
        assertFalse("BotAvatarEditorSheet must not recycle display previewBitmap", botAvatar.contains(".recycle()"))

        val adjustPhoto = resolveAppMainFile("src/main/kotlin/dev/rokbot/app/ui/components/AdjustPhotoScreen.kt").readText()
        val adjustComposableStart = adjustPhoto.indexOf("fun AdjustPhotoScreen(")
        assertTrue(adjustComposableStart >= 0)
        val adjustComposableBody = adjustPhoto.substring(adjustComposableStart)
        assertFalse(
            "AdjustPhotoScreen composable must not recycle display loadedBitmap",
            adjustComposableBody.contains(".recycle()")
        )
        // Off-screen AvatarPhotoLoader still cleans up temporary decode/failed export bitmaps
        val loaderBody = adjustPhoto.substring(0, adjustComposableStart)
        assertTrue(loaderBody.contains("decoded.recycle()"))
        assertTrue(loaderBody.contains("outBmp.recycle()"))

        val markup = resolveAppMainFile("src/main/kotlin/dev/rokbot/app/ui/chat/ImageMarkupSheet.kt").readText()
        val exportIdx = markup.indexOf("private suspend fun exportMarkedUpImage(")
        assertTrue(exportIdx >= 0)
        val markupUiBody = markup.substring(0, exportIdx)
        assertFalse(
            "ImageMarkupSheet composable must not recycle display sourceBitmap",
            markupUiBody.contains(".recycle()")
        )
        // Off-screen export still recycles outBmp after PNG compression
        val exportBody = markup.substring(exportIdx)
        assertTrue(exportBody.contains("outBmp.recycle()"))
    }

    // -------------------------------------------------------------------------
    // P2 #4: FilePreviewSheet opens SafePdfRendererSession off-main with cancellation guard
    // -------------------------------------------------------------------------

    @Test
    fun `P2-4 PdfDocumentPreviewer opens SafePdfRendererSession on Dispatchers IO inside LaunchedEffect`() {
        val src = resolveAppMainFile("src/main/kotlin/dev/rokbot/app/ui/chat/FilePreviewSheet.kt").readText()
        val start = src.indexOf("private fun PdfDocumentPreviewer(")
        val end = src.indexOf("if (pdfError != null)", start)
        assertTrue(start >= 0 && end > start)
        val body = src.substring(start, end)

        assertTrue(body.contains("LaunchedEffect(file.absolutePath)"))
        assertTrue(body.contains("withContext(Dispatchers.IO)"))
        assertTrue(body.contains("openSafePdfRendererSession(file)"))
        assertTrue(body.contains("disposedFlag"))
        assertTrue(body.contains("opened.close()"))
        assertTrue(body.contains("DisposableEffect(file.absolutePath)"))
        assertFalse(
            "openSafePdfRendererSession must not be opened synchronously inside DisposableEffect",
            body.substring(body.indexOf("DisposableEffect(file.absolutePath)")).contains("openSafePdfRendererSession(")
        )
    }

    @Test
    fun `P2-4 SafePdfRendererSession close is idempotent and prevents further renders`() {
        val closedCount = AtomicInteger(0)
        val session = SafePdfRendererSession(
            pfd = null,
            renderer = object : PdfRendererHandle {
                override val pageCount: Int get() = 3
                override fun openPage(index: Int): PdfPageHandle = object : PdfPageHandle {
                    override val width: Int get() = 100
                    override val height: Int get() = 100
                    override fun render(bitmap: Bitmap) {}
                    override fun close() {}
                }
                override fun close() {
                    closedCount.incrementAndGet()
                }
            }
        )
        assertEquals(3, session.pageCount)
        assertFalse(session.isSessionClosed())
        session.close()
        session.close()
        assertTrue(session.isSessionClosed())
        assertEquals(0, session.pageCount)
        assertNull(session.renderPage(0))
        assertEquals(1, closedCount.get())
    }

    // -------------------------------------------------------------------------
    // P2 #5: Storage voice preference synchronization
    // -------------------------------------------------------------------------

    @Test
    fun `P2-5 Storage voice preference accessors and mutators are synchronized and thread-safe`() {
        val storageClass = Storage::class.java
        val methodsToCheck = listOf(
            storageClass.getMethod("getVoicePreferenceId", Context::class.java),
            storageClass.getMethod("getVoicePreferenceId", Context::class.java, String::class.java),
            storageClass.getMethod("getVoicePreferenceSpeed", Context::class.java),
            storageClass.getMethod("getVoicePreferenceSpeed", Context::class.java, String::class.java),
            storageClass.getMethod("saveVoicePreference", Context::class.java, String::class.java, java.lang.Float.TYPE),
            storageClass.getMethod("saveVoicePreference", Context::class.java, String::class.java, String::class.java, java.lang.Float.TYPE),
            storageClass.getMethod("getVoicePreferenceObject", Context::class.java),
            storageClass.getMethod("getVoicePreferenceObject", Context::class.java, String::class.java)
        )
        for (m in methodsToCheck) {
            assertTrue("${m.name} must be synchronized", Modifier.isSynchronized(m.modifiers))
        }

        val threadCount = 8
        val startGate = CountDownLatch(1)
        val doneGate = CountDownLatch(threadCount)
        val pool = Executors.newFixedThreadPool(threadCount)
        try {
            for (i in 0 until threadCount) {
                pool.submit {
                    try {
                        startGate.await(5, TimeUnit.SECONDS)
                        Storage.saveVoicePreference(context, "agent-$i", "voice-$i", 1.0f + i * 0.1f)
                    } finally {
                        doneGate.countDown()
                    }
                }
            }
            startGate.countDown()
            assertTrue(doneGate.await(10, TimeUnit.SECONDS))
            for (i in 0 until threadCount) {
                assertEquals("voice-$i", Storage.getVoicePreferenceId(context, "agent-$i"))
                assertEquals(1.0f + i * 0.1f, Storage.getVoicePreferenceSpeed(context, "agent-$i"), 0.05f)
            }
        } finally {
            pool.shutdownNow()
        }
    }

    // -------------------------------------------------------------------------
    // P2 #6: CanvasActivity isDestroyed() callback guard
    // -------------------------------------------------------------------------

    @Test
    fun `P2-6 CanvasActivity load callbacks check isFinishing or isDestroyed`() {
        val src = resolveAppMainFile("src/main/java/dev/rokbot/nativeapp/CanvasActivity.java").readText()
        val loadIdx = src.indexOf("private void load()")
        val shareIdx = src.indexOf("private void share()")
        assertTrue(loadIdx >= 0 && shareIdx > loadIdx)
        val loadBody = src.substring(loadIdx, shareIdx)

        val guardRegex = Regex("""if \(gen != generation \|\| isFinishing\(\) \|\| isDestroyed\(\)\) return;""")
        val matches = guardRegex.findAll(loadBody).count()
        assertEquals("All 3 main.post callbacks in load() must check isFinishing() || isDestroyed()", 3, matches)

        val intent = Intent().putExtra(CanvasActivity.EXTRA_CANVAS_ID, "canvas_wave65")
        val controller = Robolectric.buildActivity(CanvasActivity::class.java, intent).create()
        val activity = controller.get()
        assertFalse(activity.isDestroyed)
        controller.destroy()
        assertTrue(activity.isDestroyed)
    }
}
