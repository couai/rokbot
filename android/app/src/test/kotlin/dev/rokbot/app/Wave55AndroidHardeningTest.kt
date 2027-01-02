package dev.rokbot.app

import android.content.Context
import android.media.AudioDeviceInfo
import android.os.Looper
import android.webkit.CookieManager
import androidx.media3.datasource.DataSpec
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.CachedTranscriptEntity
import dev.rokbot.app.data.local.ColdStartRosterCache
import dev.rokbot.app.data.local.ColdStartRosterSnapshot
import dev.rokbot.app.data.local.DraftEntity
import dev.rokbot.app.data.local.HomeSnapshotEntity
import dev.rokbot.app.data.local.HostKeyHelper
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.local.OutboxItemEntity
import dev.rokbot.app.data.local.SavedAccountStore
import dev.rokbot.app.data.local.SectionCollapseEntity
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.HostSettings
import dev.rokbot.app.data.remote.AttachmentChunkDataSource
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.chat.VoiceAudioRoute
import dev.rokbot.app.ui.chat.VoiceAudioRoutingState
import dev.rokbot.app.ui.chat.isBluetoothCommunicationDeviceType
import dev.rokbot.app.ui.chat.isWiredCommunicationDeviceType
import dev.rokbot.app.ui.chat.resolveAudioRouteOnDeviceChange
import dev.rokbot.app.ui.chat.selectCommunicationDeviceType
import dev.rokbot.app.ui.theme.PluginThemeTokenBridge
import dev.rokbot.nativeapp.ConnectionHistory
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.TailcatManager
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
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
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import java.util.Base64
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave55AndroidHardeningTest {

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
        AttachmentChunkDataSource.clearMetaCache()
        PluginThemeTokenBridge.clear()
        TailcatManager.get().clear()
    }

    @After
    fun tearDown() {
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        Storage.clearCredentials(context)
        resetCachedToken()
        AttachmentChunkDataSource.clearMetaCache()
        PluginThemeTokenBridge.clear()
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
        deviceId: String = "dev-wave55",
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

    private fun startChunkMetaMockServer(rpcCalls: AtomicInteger): MockWebServer {
        val server = MockWebServer()
        val payloadB64 = Base64.getEncoder().encodeToString("hello-chunk-bytes".toByteArray())
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path?.contains("/api/readAttachmentChunk") == true) {
                    rpcCalls.incrementAndGet()
                    val body = request.body.readUtf8()
                    // Reject the raw file:// candidate so only the stripped path resolves and gets cached in metaCache.
                    if (body.contains("\"file:///")) {
                        return MockResponse().setResponseCode(404).setBody("""{"error":"not found"}""")
                    }
                    return MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody("""{"ok":true,"bytesBase64":"$payloadB64","totalSize":17}""")
                }
                return MockResponse().setResponseCode(200).setBody("{}")
            }
        }
        server.start()
        return server
    }

    @Test
    fun `P1-2 LocalCacheDb clearHostCache deletes all 5 tables for target host while preserving other hosts`() = runBlocking {
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
        try {
            val targetHost = "host-target"
            val otherHost = "host-other"

            db.homeSnapshotDao().upsertSnapshot(HomeSnapshotEntity(targetHost, "[]", "{}", "Target", null, 100L))
            db.homeSnapshotDao().upsertSnapshot(HomeSnapshotEntity(otherHost, "[]", "{}", "Other", null, 100L))

            db.transcriptCacheDao().upsertTranscript(CachedTranscriptEntity("$targetHost:bot1", targetHost, "bot1", "[]", 100L))
            db.transcriptCacheDao().upsertTranscript(CachedTranscriptEntity("$otherHost:bot1", otherHost, "bot1", "[]", 100L))

            db.draftDao().upsertDraft(DraftEntity("$targetHost:bot1", targetHost, "bot1", "draft-t", null, null, "[]", 100L))
            db.draftDao().upsertDraft(DraftEntity("$otherHost:bot1", otherHost, "bot1", "draft-o", null, null, "[]", 100L))

            db.outboxDao().upsertItem(OutboxItemEntity("o-t", targetHost, "bot1", "n1", "msg-t", "[]", "[]", "[]", 0, 0L, null, false, 100L))
            db.outboxDao().upsertItem(OutboxItemEntity("o-o", otherHost, "bot1", "n2", "msg-o", "[]", "[]", "[]", 0, 0L, null, false, 100L))

            db.sectionCollapseDao().upsertSection(SectionCollapseEntity("$targetHost:pinned", targetHost, "pinned", true))
            db.sectionCollapseDao().upsertSection(SectionCollapseEntity("$otherHost:pinned", otherHost, "pinned", true))

            db.clearHostCache(targetHost)

            // Target host cleared across all 5 tables
            assertNull(db.homeSnapshotDao().getSnapshot(targetHost))
            assertNull(db.transcriptCacheDao().getTranscript("$targetHost:bot1"))
            assertNull(db.draftDao().getDraft("$targetHost:bot1"))
            assertTrue(db.outboxDao().getOutbox(targetHost).isEmpty())
            assertTrue(db.sectionCollapseDao().getSections(targetHost).isEmpty())

            // Other host untouched across all 5 tables
            assertNotNull(db.homeSnapshotDao().getSnapshot(otherHost))
            assertNotNull(db.transcriptCacheDao().getTranscript("$otherHost:bot1"))
            assertNotNull(db.draftDao().getDraft("$otherHost:bot1"))
            assertEquals(listOf("o-o"), db.outboxDao().getOutbox(otherHost).map { it.id })
            assertEquals(1, db.sectionCollapseDao().getSections(otherHost).size)
        } finally {
            db.close()
        }
    }

    @Test
    fun `P1-1 and P1-2 unpairCurrentHost clears cookies, chunk meta cache, all 5 DB tables, roster, tokens, and Tailcat`() = runBlocking {
        val rpcCalls = AtomicInteger(0)
        val server = startChunkMetaMockServer(rpcCalls)
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
        var repo1: ChatRepository? = null
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            seedPairedCredentials(gatewayUrl = baseUrl, token = "tok-unpair", deviceId = "dev-unpair")
            SavedAccountStore.upsertCurrent(context)
            assertTrue(SavedAccountStore.load(context).isNotEmpty())

            val hostId = HostKeyHelper.hostId(baseUrl, "dev-unpair", "alice")
            db.homeSnapshotDao().upsertSnapshot(HomeSnapshotEntity(hostId, "[]", "{}", "Alice", null, 100L))
            db.transcriptCacheDao().upsertTranscript(CachedTranscriptEntity("$hostId:bot1", hostId, "bot1", "[]", 100L))
            db.draftDao().upsertDraft(DraftEntity("$hostId:bot1", hostId, "bot1", "secret draft", null, null, "[]", 100L))
            db.outboxDao().upsertItem(OutboxItemEntity("out-1", hostId, "bot1", "n1", "hello", "[]", "[]", "[]", 0, 0L, null, false, 100L))
            db.sectionCollapseDao().upsertSection(SectionCollapseEntity("$hostId:sec", hostId, "sec", true))

            ColdStartRosterCache.writeSync(
                context,
                ColdStartRosterSnapshot(
                    hostId = hostId,
                    agents = listOf(AgentSummary(id = "bot1", name = "Bot 1")),
                    hostSettings = HostSettings(),
                    savedAt = System.currentTimeMillis()
                )
            )
            assertNotNull(ColdStartRosterCache.readSync(context, hostId))

            PluginThemeTokenBridge.update(mapOf("--rok-accent" to "#112233"))
            assertTrue(PluginThemeTokenBridge.tokens.value.isNotEmpty())

            TailcatManager.get().rememberLoopbackPort(18999)
            TailcatManager.get().markFallbackActive(10_000L)

            val cookieMgr = CookieManager.getInstance()
            cookieMgr.setAcceptCookie(true)
            cookieMgr.setCookie(baseUrl, "rokbot_session=secret-cookie")
            cookieMgr.flush()
            assertNotNull(cookieMgr.getCookie(baseUrl))

            val api = HostApiService(context, OkHttpClient(), gatewayUrlProvider = { baseUrl }, tokenProvider = { "tok-unpair" })
            val stream = HostEventStream(context, OkHttpClient()) { baseUrl }
            val repo = ChatRepository(context, api, stream, db)
            repo1 = repo

            // Populate AttachmentChunkDataSource metaCache (probing file:// -> 404, stripped -> 200 = 2 RPCs)
            val dataSource = AttachmentChunkDataSource(api)
            val chunkUri = AttachmentChunkDataSource.buildUri("bot1", "file:///secret/video.mp4")
            dataSource.open(DataSpec(chunkUri))
            dataSource.close()
            assertEquals(2, rpcCalls.get())

            // Cached open jumps straight to resolvedPath = 1 RPC (total 3)
            dataSource.open(DataSpec(chunkUri))
            dataSource.close()
            assertEquals(3, rpcCalls.get())

            repo.unpairCurrentHost()
            Shadows.shadowOf(Looper.getMainLooper()).idle()

            assertFalse(Storage.isPaired(context))
            assertTrue(SavedAccountStore.load(context).isEmpty())
            assertNull(db.homeSnapshotDao().getSnapshot(hostId))
            assertNull(db.transcriptCacheDao().getTranscript("$hostId:bot1"))
            assertNull(db.draftDao().getDraft("$hostId:bot1"))
            assertTrue(db.outboxDao().getOutbox(hostId).isEmpty())
            assertTrue(db.sectionCollapseDao().getSections(hostId).isEmpty())
            assertNull(ColdStartRosterCache.readSync(context, hostId))
            assertTrue(PluginThemeTokenBridge.tokens.value.isEmpty())
            assertFalse(TailcatManager.get().isFallbackActive)
            assertNull(cookieMgr.getCookie(baseUrl))

            // Re-opening same chunk URI must re-probe file:// -> 404 then stripped -> 200 (2 RPCs, total 5) because metaCache was cleared
            val dsAfter = AttachmentChunkDataSource(api)
            dsAfter.open(DataSpec(chunkUri))
            dsAfter.close()
            assertEquals(5, rpcCalls.get())
        } finally {
            repo1?.closeAndAwait()
            db.close()
            server.shutdown()
        }
    }

    @Test
    fun `P1-1 switchSavedAccount and clearPersistentWebViewAndMediaCaches purge WebView cookies and chunk meta cache`() = runBlocking {
        val rpcCalls = AtomicInteger(0)
        val server = startChunkMetaMockServer(rpcCalls)
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
        var repo2: ChatRepository? = null
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            seedPairedCredentials(gatewayUrl = baseUrl, token = "tok-switch", deviceId = "dev-switch")
            val entry = ConnectionHistory.recordCurrent(context)
            assertNotNull(entry)
            SavedAccountStore.upsertCurrent(context)

            val cookieMgr = CookieManager.getInstance()
            cookieMgr.setAcceptCookie(true)
            cookieMgr.setCookie(baseUrl, "rokbot_session=acct-a-cookie")
            cookieMgr.flush()
            assertNotNull(cookieMgr.getCookie(baseUrl))

            val api = HostApiService(context, OkHttpClient(), gatewayUrlProvider = { baseUrl }, tokenProvider = { "tok-switch" })
            val stream = HostEventStream(context, OkHttpClient()) { baseUrl }
            val repo = ChatRepository(context, api, stream, db)
            repo2 = repo

            val ds = AttachmentChunkDataSource(api)
            val chunkUri = AttachmentChunkDataSource.buildUri("bot1", "file:///attachments/clip.mp4")
            // Cold open probes file:// (404) then stripped (200) = 2 RPCs
            ds.open(DataSpec(chunkUri))
            ds.close()
            assertEquals(2, rpcCalls.get())

            // Warm open uses metaCache = 1 RPC (total 3)
            ds.open(DataSpec(chunkUri))
            ds.close()
            assertEquals(3, rpcCalls.get())

            val switchRes = repo.switchSavedAccount(entry!!.id)
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertTrue(switchRes.isSuccess)
            assertNull(cookieMgr.getCookie(baseUrl))

            // Verify metaCache was cleared by switchSavedAccount -> re-probes = 2 RPCs (total 5)
            ds.open(DataSpec(chunkUri))
            ds.close()
            assertEquals(5, rpcCalls.get())

            // Direct helper test (covers MainActivity.onSignedOut path)
            cookieMgr.setCookie(baseUrl, "rokbot_session=after-switch")
            cookieMgr.flush()
            assertNotNull(cookieMgr.getCookie(baseUrl))
            ChatRepository.clearPersistentWebViewAndMediaCaches()
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertNull(cookieMgr.getCookie(baseUrl))
            // metaCache was cleared again -> re-probes = 2 RPCs (total 7)
            ds.open(DataSpec(chunkUri))
            ds.close()
            assertEquals(7, rpcCalls.get())
        } finally {
            repo2?.closeAndAwait()
            db.close()
            server.shutdown()
        }
    }

    @Test
    fun `P2-6 resolveAudioRouteOnDeviceChange handles dynamic Bluetooth and wired connect and disconnect`() {
        val initial = VoiceAudioRoutingState(
            route = VoiceAudioRoute.SPEAKER,
            bluetoothAvailable = false,
            wiredAvailable = false
        )

        // 1. Bluetooth connects mid-call -> switches to BLUETOOTH and exposes bluetoothAvailable=true
        val btJoined = resolveAudioRouteOnDeviceChange(initial, btConnected = true, wiredConnected = false)
        assertEquals(VoiceAudioRoute.BLUETOOTH, btJoined.route)
        assertTrue(btJoined.bluetoothAvailable)
        assertFalse(btJoined.wiredAvailable)

        // 2. Bluetooth disconnects with no wired headset -> falls back cleanly to SPEAKER
        val btLeftToSpeaker = resolveAudioRouteOnDeviceChange(btJoined, btConnected = false, wiredConnected = false)
        assertEquals(VoiceAudioRoute.SPEAKER, btLeftToSpeaker.route)
        assertFalse(btLeftToSpeaker.bluetoothAvailable)

        // 3. Wired headset connects while on SPEAKER -> routes to EARPIECE with wiredAvailable=true
        val wiredJoined = resolveAudioRouteOnDeviceChange(btLeftToSpeaker, btConnected = false, wiredConnected = true)
        assertEquals(VoiceAudioRoute.EARPIECE, wiredJoined.route)
        assertTrue(wiredJoined.wiredAvailable)
        assertFalse(wiredJoined.bluetoothAvailable)

        // 4. Bluetooth connects while wired is plugged in -> BT takes priority, wiredAvailable stays true
        val btOverWired = resolveAudioRouteOnDeviceChange(wiredJoined, btConnected = true, wiredConnected = true)
        assertEquals(VoiceAudioRoute.BLUETOOTH, btOverWired.route)
        assertTrue(btOverWired.bluetoothAvailable)
        assertTrue(btOverWired.wiredAvailable)

        // 5. Bluetooth disconnects while wired headset is still connected -> falls back to EARPIECE (wired)
        val btLeftToWired = resolveAudioRouteOnDeviceChange(btOverWired, btConnected = false, wiredConnected = true)
        assertEquals(VoiceAudioRoute.EARPIECE, btLeftToWired.route)
        assertFalse(btLeftToWired.bluetoothAvailable)
        assertTrue(btLeftToWired.wiredAvailable)

        // 6. Wired headset unplugs -> falls back to SPEAKER
        val wiredUnplugged = resolveAudioRouteOnDeviceChange(btLeftToWired, btConnected = false, wiredConnected = false)
        assertEquals(VoiceAudioRoute.SPEAKER, wiredUnplugged.route)
        assertFalse(wiredUnplugged.wiredAvailable)

        // 7. Device type classifiers & selection priority
        assertTrue(isBluetoothCommunicationDeviceType(AudioDeviceInfo.TYPE_BLUETOOTH_SCO))
        assertTrue(isBluetoothCommunicationDeviceType(AudioDeviceInfo.TYPE_BLE_HEADSET))
        assertTrue(isWiredCommunicationDeviceType(AudioDeviceInfo.TYPE_WIRED_HEADSET))
        assertTrue(isWiredCommunicationDeviceType(AudioDeviceInfo.TYPE_USB_HEADSET))
        assertEquals(
            AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            selectCommunicationDeviceType(
                listOf(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, AudioDeviceInfo.TYPE_BLUETOOTH_SCO),
                VoiceAudioRoute.BLUETOOTH
            )
        )
        assertEquals(
            AudioDeviceInfo.TYPE_BUILTIN_SPEAKER,
            selectCommunicationDeviceType(
                listOf(AudioDeviceInfo.TYPE_BUILTIN_SPEAKER, AudioDeviceInfo.TYPE_BUILTIN_EARPIECE),
                VoiceAudioRoute.SPEAKER
            )
        )
    }
}
