package dev.rokbot.app

import android.content.Context
import android.os.Looper
import android.os.SystemClock
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.ChatReadStateStore
import dev.rokbot.app.data.local.HostKeyHelper
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.local.PersistedChatPosition
import dev.rokbot.app.data.local.SavedAccountStore
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.model.SavedAccountRecord
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.ui.chat.AudioBubbleCoordinator
import dev.rokbot.app.ui.chat.VoiceMemoPlaybackEngine
import dev.rokbot.app.ui.chat.VoiceMemoSource
import dev.rokbot.app.ui.chat.buildOrderedVoiceMemoSources
import dev.rokbot.app.ui.chat.buildVoiceMemoKey
import dev.rokbot.app.ui.chat.cards.configureSandboxedMcpWebView
import dev.rokbot.app.ui.chat.extractVoiceMemoPlaylistSignature
import dev.rokbot.nativeapp.ConnectionHistory
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.TailcatManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import okhttp3.OkHttpClient
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import org.robolectric.shadows.ShadowSystemClock
import java.io.File
import java.lang.reflect.Proxy
import java.time.Duration
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave66AndroidHardeningTest {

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
        TailcatManager.get().resetBridgeForTest()
        TailcatManager.get().clear()
        AudioBubbleCoordinator.resetForTest()
        VoiceMemoPlaybackEngine.resetForTest()
        VoiceMemoPlaybackEngine.attachCoordinatorHooks()
    }

    @After
    fun tearDown() {
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        VoiceMemoPlaybackEngine.resetForTest()
        AudioBubbleCoordinator.resetForTest()
        TailcatManager.get().resetBridgeForTest()
        TailcatManager.get().clear()
        Storage.clearCredentials(context)
        resetCachedToken()
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE).edit().clear().commit()
        Dispatchers.resetMain()
    }

    private fun resetCachedToken() {
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, null)
        plainField.set(null, null)
    }

    private fun resolveAppMainFile(relPath: String): File {
        val direct = File(relPath)
        if (direct.exists()) return direct
        val fromRoot = File("app/$relPath")
        if (fromRoot.exists()) return fromRoot
        return direct
    }

    private fun seedTailcatPrefs(
        link: String = "tailcat://connect/tc${"a".repeat(42)}?port=8000",
        enabled: Boolean = true
    ) {
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
            .edit()
            .putBoolean("tailcatEnabled", enabled)
            .putBoolean("preferTailcat", enabled)
            .putString("tailcatLink", link)
            .putString("gatewayUrl", link)
            .commit()
    }

    private fun seedPairedCredentials(
        gatewayUrl: String,
        token: String,
        deviceId: String,
        username: String = "alice"
    ) {
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
            .edit()
            .putString("token", "test-cipher-$token")
            .putString("gatewayUrl", gatewayUrl)
            .putString("deviceId", deviceId)
            .putString("accountUsername", username)
            .putBoolean("tailcatEnabled", false)
            .putBoolean("preferTailcat", false)
            .commit()
    }

    private fun fakeExoPlayer(
        playing: AtomicBoolean,
        positionMs: AtomicLong,
        durationMs: Long = 6_000L
    ): ExoPlayer {
        return Proxy.newProxyInstance(
            ExoPlayer::class.java.classLoader,
            arrayOf(ExoPlayer::class.java)
        ) { _, method, _ ->
            when (method.name) {
                "isPlaying" -> playing.get()
                "getPlayWhenReady" -> playing.get()
                "getPlaybackState" -> Player.STATE_READY
                "getDuration" -> durationMs
                "getCurrentPosition" -> positionMs.get()
                "equals" -> false
                "hashCode" -> 0
                "toString" -> "FakeExoPlayer"
                else -> when (method.returnType) {
                    java.lang.Boolean.TYPE -> false
                    java.lang.Integer.TYPE -> 0
                    java.lang.Long.TYPE -> 0L
                    java.lang.Float.TYPE -> 0f
                    else -> null
                }
            }
        } as ExoPlayer
    }

    private fun fakeWebRequest(url: String): WebResourceRequest =
        object : WebResourceRequest {
            override fun getUrl() = android.net.Uri.parse(url)
            override fun isForMainFrame() = false
            override fun isRedirect() = false
            override fun hasGesture() = false
            override fun getMethod() = "GET"
            override fun getRequestHeaders() = emptyMap<String, String>()
        }

    // -------------------------------------------------------------------------
    // 1. P1 #4: McpAppCard does not mutate process-wide CookieManager.setAcceptCookie
    // -------------------------------------------------------------------------

    @Test
    fun `P1-4 McpAppCard preserves process-wide CookieManager acceptCookie while hardening per-WebView settings`() {
        val mcpCardFile = resolveAppMainFile("src/main/kotlin/dev/rokbot/app/ui/chat/cards/McpAppCard.kt")
        assertTrue("McpAppCard.kt must exist", mcpCardFile.exists())
        val source = mcpCardFile.readText()
        assertFalse(
            "McpAppCard must not call process-wide CookieManager.getInstance().setAcceptCookie(...)",
            source.contains("setAcceptCookie(")
        )
        assertTrue(
            "McpAppCard must keep per-WebView setAcceptThirdPartyCookies(..., false)",
            source.contains("setAcceptThirdPartyCookies(")
        )

        val cookieMgr = CookieManager.getInstance()
        cookieMgr.setAcceptCookie(true)
        val webView = WebView(context)
        try {
            configureSandboxedMcpWebView(webView)
            assertTrue("Process-wide cookies must remain enabled for authenticated WebViews", cookieMgr.acceptCookie())
            assertFalse(cookieMgr.acceptThirdPartyCookies(webView))
            assertTrue(webView.settings.blockNetworkLoads)
            val blocked = webView.webViewClient.shouldInterceptRequest(
                webView,
                fakeWebRequest("https://evil.example/payload.js")
            )
            assertNotNull(blocked)
        } finally {
            webView.stopLoading()
            webView.destroy()
        }
    }

    // -------------------------------------------------------------------------
    // 2. P2 #6: TailcatManager atomic commitPendingIfGeneration & boot-time backoff
    // -------------------------------------------------------------------------

    @Test
    fun `P2-6 TailcatManager commitPendingIfGeneration rejects stale generation atomically and stops pending`() {
        val stoppedHandles = CopyOnWriteArrayList<Int>()
        TailcatManager.get().setBridgeForTest(object : TailcatManager.Bridge {
            override fun isAvailable(): Boolean = true
            override fun safeIdentity(): String = "{\"node\":\"test\"}"
            override fun safeStart(configJson: String): String = "{}"
            override fun safeStatus(handle: Int): String =
                if (handle == 201) """{"listening":true,"state":"connecting","path":"direct"}""" else "{}"
            override fun safeStop(handle: Int) {
                stoppedHandles.add(handle)
            }
        })

        val gen1 = TailcatManager.get().tunnelGenerationForTest
        val stalePending = TailcatManager.TunnelSession(
            101,
            "http://127.0.0.1:41001",
            "tailcat://connect/tc${"a".repeat(42)}?port=8000",
            "{}",
            "direct"
        )
        // Advance tunnelGeneration via clear() before commitPendingIfGeneration runs
        TailcatManager.get().clear()
        val committedStale = TailcatManager.get().commitPendingIfGeneration(stalePending, gen1)
        assertFalse("Stale generation commit must be rejected", committedStale)
        assertFalse("Stale pending session must not become active", TailcatManager.get().hasActiveTunnel())
        assertTrue("Rejected stale pending handle 101 must be stopped", stoppedHandles.contains(101))

        val currentGen = TailcatManager.get().tunnelGenerationForTest
        val freshPending = TailcatManager.TunnelSession(
            102,
            "http://127.0.0.1:41002",
            "tailcat://connect/tc${"a".repeat(42)}?port=8000",
            "{}",
            "direct"
        )
        val committedFresh = TailcatManager.get().commitPendingIfGeneration(freshPending, currentGen)
        assertTrue("Matching generation commit must succeed", committedFresh)
        assertTrue(TailcatManager.get().hasActiveTunnel())
        assertEquals("http://127.0.0.1:41002", TailcatManager.get().activeLocalUrl)
        assertFalse("Active handle 102 must not be stopped", stoppedHandles.contains(102))
    }

    @Test
    fun `P2-6 TailcatManager clears failures with lastAttemptMs and guards boot-time low elapsedRealtime against false backoff`() {
        seedTailcatPrefs()
        val startCalls = AtomicInteger(0)
        val stoppedHandles = CopyOnWriteArrayList<Int>()
        TailcatManager.get().setBridgeForTest(object : TailcatManager.Bridge {
            override fun isAvailable(): Boolean = true
            override fun safeIdentity(): String = "{\"node\":\"test\"}"
            override fun safeStart(configJson: String): String {
                startCalls.incrementAndGet()
                return "{}"
            }
            override fun safeStatus(handle: Int): String =
                if (handle == 201) """{"listening":true,"state":"connecting","path":"direct"}""" else "{}"
            override fun safeStop(handle: Int) {
                stoppedHandles.add(handle)
            }
        })

        // 1. Boot-time low elapsedRealtime (< computeResolverBackoffMs(3) = 2000ms) with residual failures > 0 and lastAttemptMs == 0L
        assertTrue("Expected low Robolectric elapsedRealtime for boot-time simulation", SystemClock.elapsedRealtime() < 2_000L)
        val failuresField = TailcatManager::class.java.getDeclaredField("failures").apply { isAccessible = true }
        val lastAttemptField = TailcatManager::class.java.getDeclaredField("lastAttemptMs").apply { isAccessible = true }
        val activeStartedField = TailcatManager::class.java.getDeclaredField("activeStartedAtMs").apply { isAccessible = true }
        val lockField = TailcatManager::class.java.getDeclaredField("lock").apply { isAccessible = true }
        val lockObj = lockField.get(TailcatManager.get())!!
        synchronized(lockObj) {
            failuresField.setInt(TailcatManager.get(), 3)
            lastAttemptField.setLong(TailcatManager.get(), 0L)
        }

        var resolveErr: IllegalStateException? = null
        try {
            TailcatManager.get().resolveServerUrl(context)
        } catch (e: IllegalStateException) {
            resolveErr = e
        }
        assertNotNull(resolveErr)
        assertFalse(
            "lastAttemptMs == 0L must not trigger false boot-time backoff",
            resolveErr!!.message.orEmpty().contains("backoff", ignoreCase = true)
        )
        assertEquals("safeStart must have been attempted once", 1, startCalls.get())

        // 2. probeAndRecoverInternal restart clears failures = 0 alongside lastAttemptMs = 0L before calling resolveServerUrl
        val gen = TailcatManager.get().tunnelGenerationForTest
        val activeSession = TailcatManager.TunnelSession(
            201,
            "http://127.0.0.1:42001",
            "tailcat://connect/tc${"a".repeat(42)}?port=8000",
            "{}",
            "direct"
        )
        assertTrue(TailcatManager.get().commitPendingIfGeneration(activeSession, gen))
        synchronized(lockObj) {
            failuresField.setInt(TailcatManager.get(), 5)
            lastAttemptField.setLong(TailcatManager.get(), 0L)
            activeStartedField.setLong(TailcatManager.get(), 0L)
        }
        val probeRes = TailcatManager.get().ensureReadyForForeground(context, true)
        assertFalse(probeRes.reachable)
        assertTrue(probeRes.restarted)
        assertTrue("Stale handle 201 must be stopped during restart", stoppedHandles.contains(201))
        assertEquals("Restart path must have invoked safeStart (pinned + ephemeral fallback) without false backoff", 3, startCalls.get())
        assertEquals(
            "failures must have been cleared to 0 before restart attempt (1 from resolveServerUrl + 1 from probeAndRecoverInternal = 2, not >= 5)",
            2,
            TailcatManager.get().failuresForTest
        )

        // 3. With real lastAttemptMs > 0L and elapsedRealtime still within backoff, backoff still applies
        synchronized(lockObj) {
            val activeField = TailcatManager::class.java.getDeclaredField("active").apply { isAccessible = true }
            activeField.set(TailcatManager.get(), null)
            failuresField.setInt(TailcatManager.get(), 2)
            lastAttemptField.setLong(TailcatManager.get(), SystemClock.elapsedRealtime())
        }
        ShadowSystemClock.advanceBy(Duration.ofMillis(100))
        var backoffErr: IllegalStateException? = null
        try {
            TailcatManager.get().resolveServerUrl(context)
        } catch (e: IllegalStateException) {
            backoffErr = e
        }
        assertNotNull(backoffErr)
        assertTrue(
            "Active failure backoff with lastAttemptMs > 0L must still hold",
            backoffErr!!.message.orEmpty().contains("backoff", ignoreCase = true)
        )
        assertEquals("safeStart must not be called during active backoff", 3, startCalls.get())
    }

    // -------------------------------------------------------------------------
    // 3. P2 #7: Attachment-level identity in VoiceMemoSource & VoiceMemoPlaybackEngine
    // -------------------------------------------------------------------------

    @Test
    fun `P2-7 VoiceMemoPlaybackEngine requires matching attachmentIndex alongside agentId and entryId on memoKey change`() {
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
        var repo: ChatRepository? = null
        try {
            val client = OkHttpClient()
            val createdRepo = ChatRepository(
                context,
                HostApiService(context, client),
                HostEventStream(context, client) { null },
                db
            )
            repo = createdRepo

            val ref0Synth = AttachmentRef(
                kind = "audio",
                fileName = "part0.mp3",
                transcript = "First attachment",
                durationMs = 4_000L,
                audioStatus = "synthesizing",
                liveStreamUrl = "/api/live/0"
            )
            val ref1Synth = AttachmentRef(
                kind = "audio",
                fileName = "part1.mp3",
                transcript = "Second attachment",
                durationMs = 5_000L,
                audioStatus = "synthesizing",
                liveStreamUrl = "/api/live/1"
            )
            val key0Synth = buildVoiceMemoKey("bot-1", ref0Synth, "First attachment", 4_000L, entryId = "e-multi")
            val key1Synth = buildVoiceMemoKey("bot-1", ref1Synth, "Second attachment", 5_000L, entryId = "e-multi")

            val source0Synth = VoiceMemoSource(
                memoKey = key0Synth,
                agentId = "bot-1",
                entryId = "e-multi",
                ref = ref0Synth,
                isUser = false,
                transcript = "First attachment",
                estimatedFallbackMs = 4_000L,
                isZh = false,
                repository = repo,
                attachmentIndex = 0
            )
            val source1Synth = VoiceMemoSource(
                memoKey = key1Synth,
                agentId = "bot-1",
                entryId = "e-multi",
                ref = ref1Synth,
                isUser = false,
                transcript = "Second attachment",
                estimatedFallbackMs = 5_000L,
                isZh = false,
                repository = repo,
                attachmentIndex = 1
            )

            val ref0Ready = ref0Synth.copy(path = "/api/files/part0.mp3", audioStatus = null, liveStreamUrl = null)
            val ref1Ready = ref1Synth.copy(path = "/api/files/part1.mp3", audioStatus = null, liveStreamUrl = null)
            val key0Ready = buildVoiceMemoKey("bot-1", ref0Ready, "First attachment", 4_000L, entryId = "e-multi")
            val key1Ready = buildVoiceMemoKey("bot-1", ref1Ready, "Second attachment", 5_000L, entryId = "e-multi")
            val source0Ready = source0Synth.copy(memoKey = key0Ready, ref = ref0Ready)
            val source1Ready = source1Synth.copy(memoKey = key1Ready, ref = ref1Ready)

            // Play attachment 0
            val playing = AtomicBoolean(true)
            val pos = AtomicLong(1_000L)
            VoiceMemoPlaybackEngine.attachTestPlayerForUnitTest(
                source = source0Synth,
                testPlayer = fakeExoPlayer(playing, pos, 4_000L),
                seekHandler = {},
                isLive = true
            )
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertEquals(key0Synth, VoiceMemoPlaybackEngine.state.value.activeKey)

            // Sibling attachment 1 finalizing in the SAME entryId must NOT steal or rebind activeKey!
            VoiceMemoPlaybackEngine.onSourceUpdated(context, source1Ready)
            assertEquals(
                "Sibling attachmentIndex=1 finalizing must not rebind attachmentIndex=0",
                key0Synth,
                VoiceMemoPlaybackEngine.state.value.activeKey
            )

            // Playlist update containing both siblings (while attachment 1 is active) must match attachmentIndex=1
            playing.set(false)
            Shadows.shadowOf(Looper.getMainLooper()).idleFor(120L, TimeUnit.MILLISECONDS)
            VoiceMemoPlaybackEngine.resetForTest()
            VoiceMemoPlaybackEngine.attachCoordinatorHooks()

            playing.set(true)
            VoiceMemoPlaybackEngine.attachTestPlayerForUnitTest(
                source = source1Synth,
                testPlayer = fakeExoPlayer(playing, pos, 5_000L),
                seekHandler = {},
                isLive = true
            )
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertEquals(key1Synth, VoiceMemoPlaybackEngine.state.value.activeKey)

            VoiceMemoPlaybackEngine.updatePlaylistSources(
                context,
                "bot-1",
                listOf(source0Ready, source1Ready)
            )
            assertEquals(
                "updatePlaylistSources must rebind to attachmentIndex=1, not sibling attachmentIndex=0",
                key1Ready,
                VoiceMemoPlaybackEngine.state.value.activeKey
            )
            assertNotEquals(key0Ready, VoiceMemoPlaybackEngine.state.value.activeKey)

            // Verify playlist signature extraction preserves attachmentIndex across multi-attachment messages
            val bubble = NormalizedChatItem.MessageBubble(
                entryId = "e-multi",
                seq = 1L,
                timestampMs = 100L,
                isUser = false,
                content = "",
                isStreaming = false,
                author = null,
                senderName = "Bot",
                attachments = listOf(ref0Ready, ref1Ready),
                replyTo = null,
                localStatus = null,
                localError = null,
                clientNonce = null,
                voiceMemo = true
            )
            val sig = extractVoiceMemoPlaylistSignature(listOf(bubble))
            assertEquals(2, sig.size)
            assertEquals(0, sig[0].attachmentIndex)
            assertEquals(1, sig[1].attachmentIndex)
            val ordered = buildOrderedVoiceMemoSources(sig, "bot-1", isZh = false, repository = createdRepo)
            assertEquals(0, ordered[0].attachmentIndex)
            assertEquals(1, ordered[1].attachmentIndex)

            playing.set(false)
            Shadows.shadowOf(Looper.getMainLooper()).idleFor(120L, TimeUnit.MILLISECONDS)
        } finally {
            repo?.closeBlockingForTest()
            db.close()
        }
    }

    // -------------------------------------------------------------------------
    // 4. P2 #8: ChatReadStateStore.clearHost on unpairCurrentHost & removeSavedAccount
    // -------------------------------------------------------------------------

    @Test
    fun `P2-8 ChatReadStateStore clearHost clears memory and prefs per host and runs on unpair and account removal`() = runBlocking {
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
        var repo: ChatRepository? = null
        try {
            // 1. Direct ChatReadStateStore.clearHost behavior
            ChatReadStateStore.update(context, "host-a", "agent-1") {
                PersistedChatPosition(lastReadEntryId = "e-a1", unreadCount = 3, scrollItemIndex = 2)
            }
            ChatReadStateStore.update(context, "host-b", "agent-1") {
                PersistedChatPosition(lastReadEntryId = "e-b1", unreadCount = 5, scrollItemIndex = 4)
            }
            assertNotNull(Storage.getStringPref(context, "chat_read_state_v1_host-a", null))
            assertNotNull(Storage.getStringPref(context, "chat_read_state_v1_host-b", null))

            ChatReadStateStore.clearHost(context, "host-a")
            assertNull(Storage.getStringPref(context, "chat_read_state_v1_host-a", null))
            assertNull(ChatReadStateStore.get(context, "host-a", "agent-1").lastReadEntryId)
            assertEquals(0, ChatReadStateStore.get(context, "host-a", "agent-1").unreadCount)
            assertEquals("e-b1", ChatReadStateStore.get(context, "host-b", "agent-1").lastReadEntryId)

            // 2. removeSavedAccount clears both accountId and computed HostKeyHelper.hostId
            val acctHostUrl = "https://removed-host.example.test"
            val acctDeviceId = "dev-removed"
            val acctUser = "bob"
            val acctId = "acct-removed-1"
            val computedRemovedHostId = HostKeyHelper.hostId(acctHostUrl, acctDeviceId, acctUser)
            val otherHostId = "host-untouched"

            val saveMethod = SavedAccountStore::class.java.getDeclaredMethod(
                "saveRaw",
                Context::class.java,
                List::class.java
            ).apply { isAccessible = true }
            saveMethod.invoke(
                SavedAccountStore,
                context,
                listOf(
                    SavedAccountRecord(
                        id = acctId,
                        hostUrl = acctHostUrl,
                        username = acctUser,
                        displayName = "Bob",
                        deviceId = acctDeviceId,
                        updatedAtMs = 1000L
                    )
                )
            )
            ChatReadStateStore.update(context, acctId, "bot-x") {
                PersistedChatPosition(lastReadEntryId = "m1", unreadCount = 2)
            }
            ChatReadStateStore.update(context, computedRemovedHostId, "bot-x") {
                PersistedChatPosition(lastReadEntryId = "m2", unreadCount = 4)
            }
            ChatReadStateStore.update(context, otherHostId, "bot-x") {
                PersistedChatPosition(lastReadEntryId = "m3", unreadCount = 7)
            }

            // Seed active host so removeSavedAccount takes the non-active branch
            val activeUrl = "https://active-host.example.test"
            val activeDev = "dev-active"
            val activeUser = "alice"
            seedPairedCredentials(activeUrl, "tok-active", activeDev, activeUser)
            ConnectionHistory.recordCurrent(context)
            SavedAccountStore.upsertCurrent(context)
            val activeHostId = HostKeyHelper.hostId(activeUrl, activeDev, activeUser)
            ChatReadStateStore.update(context, activeHostId, "bot-active") {
                PersistedChatPosition(lastReadEntryId = "m-active", unreadCount = 1)
            }

            val client = OkHttpClient()
            val createdRepo = ChatRepository(
                context,
                HostApiService(context, client, gatewayUrlProvider = { activeUrl }, tokenProvider = { "tok-active" }),
                HostEventStream(context, client) { activeUrl },
                db
            )
            repo = createdRepo
            createdRepo.refreshHostId()

            assertTrue(createdRepo.removeSavedAccount(acctId))
            assertNull(Storage.getStringPref(context, "chat_read_state_v1_$acctId", null))
            assertNull(Storage.getStringPref(context, "chat_read_state_v1_$computedRemovedHostId", null))
            assertNull(ChatReadStateStore.get(context, computedRemovedHostId, "bot-x").lastReadEntryId)
            assertEquals("m3", ChatReadStateStore.get(context, otherHostId, "bot-x").lastReadEntryId)
            assertEquals("m-active", ChatReadStateStore.get(context, activeHostId, "bot-active").lastReadEntryId)

            // 3. unpairCurrentHost clears the active host's ChatReadStateStore while leaving unrelated hosts intact
            createdRepo.unpairCurrentHost()
            assertNull(Storage.getStringPref(context, "chat_read_state_v1_$activeHostId", null))
            assertNull(ChatReadStateStore.get(context, activeHostId, "bot-active").lastReadEntryId)
            assertEquals("m3", ChatReadStateStore.get(context, otherHostId, "bot-x").lastReadEntryId)
        } finally {
            repo?.closeAndAwait()
            ChatReadStateStore.clearHost(context, "host-a")
            ChatReadStateStore.clearHost(context, "host-b")
            ChatReadStateStore.clearHost(context, "host-untouched")
            db.close()
        }
    }

    @Test
    fun `ChatRepository closeAndAwait cancels active Room observers cleanly before db close without leaking UncaughtExceptionsBeforeTest`() {
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
        var repo: ChatRepository? = null
        try {
            val gateway = "https://close-await.example.test"
            val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
            prefs.edit()
                .putString("token", "cipher-close")
                .putString("gatewayUrl", gateway)
                .putString("deviceId", "dev-close")
                .commit()
            val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
            val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
            cipherField.set(null, "cipher-close")
            plainField.set(null, "tok-close")

            val client = OkHttpClient()
            val createdRepo = ChatRepository(
                context,
                HostApiService(context, client, gatewayUrlProvider = { gateway }, tokenProvider = { "tok-close" }),
                HostEventStream(context, client) { gateway },
                db
            )
            repo = createdRepo

            runBlocking {
                val hostId = createdRepo.refreshHostId()
                db.draftDao().upsertDraft(
                    dev.rokbot.app.data.local.DraftEntity(
                        draftKey = HostKeyHelper.scopedKey(hostId, "bot-1"),
                        hostId = hostId,
                        agentId = "bot-1",
                        text = "draft",
                        quoteEntryId = null,
                        quoteExcerpt = null,
                        attachmentsJson = "[]",
                        updatedAt = 100L
                    )
                )
                createdRepo.loadSnapshotThenRefresh()
                createdRepo.closeAndAwait()
            }
        } finally {
            repo?.closeBlockingForTest()
            db.close()
        }

        // Subsequent runTest must observe zero uncaught coroutine exceptions from closed DB observers
        runTest {
            val verifyDb = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
                .allowMainThreadQueries()
                .build()
            try {
                assertNull(verifyDb.homeSnapshotDao().getSnapshot("nonexistent"))
            } finally {
                verifyDb.close()
            }
        }
    }
}
