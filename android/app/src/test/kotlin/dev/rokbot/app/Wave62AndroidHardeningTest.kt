package dev.rokbot.app

import android.Manifest
import android.app.Application
import android.app.Notification
import android.app.Service
import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.content.MutableContextWrapper
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.net.Uri
import android.os.Looper
import android.webkit.WebView
import android.widget.TextView
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.ColdStartRosterCache
import dev.rokbot.app.data.local.ColdStartRosterSnapshot
import dev.rokbot.app.data.local.HostKeyHelper
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.local.MediaDiskCache
import dev.rokbot.app.data.local.VoiceCallCrashJournal
import dev.rokbot.app.data.local.VoiceCallCrashJournalEntry
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.model.HostSettings
import dev.rokbot.app.data.model.VoiceCallTurn
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.chat.InlineFaviconCache
import dev.rokbot.app.ui.chat.VoiceMemoTranscriptCache
import dev.rokbot.app.ui.chat.buildVoiceMemoTranscriptCacheKey
import dev.rokbot.app.ui.plugins.CachedWorkbenchEntry
import dev.rokbot.app.ui.plugins.WorkbenchWebViewCallbacks
import dev.rokbot.app.widget.WidgetDeckItem
import dev.rokbot.app.widget.WidgetDeckSnapshot
import dev.rokbot.app.widget.WidgetDeckStore
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.TailcatManager
import dev.rokbot.nativeapp.UpdateDownloadService
import dev.rokbot.nativeapp.UpdateManager
import dev.rokbot.nativeapp.VoiceCallService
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
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import java.io.File
import java.security.KeyStore
import java.security.KeyStoreSpi
import java.security.Provider
import java.security.Security
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import javax.crypto.KeyGenerator
import javax.crypto.KeyGeneratorSpi
import javax.crypto.SecretKey

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave62AndroidHardeningTest {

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
        TailcatManager.get().clearFallback()
        TailcatManager.get().clearDirectFallbackUnhealthy()
        VoiceMemoTranscriptCache.clear()
        InlineFaviconCache.clear()
        VoiceCallService.setActionListener(null)
    }

    @After
    fun tearDown() {
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        Storage.clearCredentials(context)
        resetCachedToken()
        TailcatManager.get().clear()
        TailcatManager.get().clearFallback()
        TailcatManager.get().clearDirectFallbackUnhealthy()
        VoiceMemoTranscriptCache.clear()
        InlineFaviconCache.clear()
        VoiceCallService.setActionListener(null)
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
        deviceId: String = "dev-wave62",
        username: String = "alice",
        userId: String = "uid-alice",
        role: String = "admin"
    ) {
        val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
        val fakeCipher = "test-cipher-$token"
        prefs.edit()
            .putString("token", fakeCipher)
            .putString("gatewayUrl", gatewayUrl)
            .putString("deviceId", deviceId)
            .putString("accountUsername", username)
            .putString("accountUserId", userId)
            .putString("accountRole", role)
            .putBoolean("tailcatEnabled", false)
            .putBoolean("preferTailcat", false)
            .commit()
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, fakeCipher)
        plainField.set(null, token)
    }

    private fun resolveAppMainFile(relPath: String): File {
        val direct = File(relPath)
        if (direct.exists()) return direct
        val fromRoot = File("app/$relPath")
        if (fromRoot.exists()) return fromRoot
        return direct
    }

    private fun installTestAndroidKeyStoreProvider(): Boolean {
        if (Security.getProvider("AndroidKeyStore") != null) return false
        val sharedKey = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        val provider = object : Provider("AndroidKeyStore", 1.0, "Test KeyStore") {
            init {
                put("KeyStore.AndroidKeyStore", TestAndroidKeyStoreSpi::class.java.name)
                put("KeyGenerator.AES", TestAesKeyGeneratorSpi::class.java.name)
            }
        }
        TestAndroidKeyStoreSpi.sharedKey = sharedKey
        TestAesKeyGeneratorSpi.sharedKey = sharedKey
        Security.insertProviderAt(provider, 1)
        return true
    }

    class TestAndroidKeyStoreSpi : KeyStoreSpi() {
        companion object {
            @Volatile var sharedKey: SecretKey? = null
        }
        override fun engineGetKey(alias: String?, password: CharArray?): java.security.Key? = sharedKey
        override fun engineGetEntry(
            alias: String?,
            protParam: KeyStore.ProtectionParameter?
        ): KeyStore.Entry = KeyStore.SecretKeyEntry(sharedKey!!)
        override fun engineEntryInstanceOf(
            alias: String?,
            entryClass: Class<out KeyStore.Entry>
        ): Boolean = entryClass.isAssignableFrom(KeyStore.SecretKeyEntry::class.java)
        override fun engineGetCertificateChain(alias: String?): Array<java.security.cert.Certificate>? = null
        override fun engineGetCertificate(alias: String?): java.security.cert.Certificate? = null
        override fun engineGetCreationDate(alias: String?): java.util.Date? = java.util.Date()
        override fun engineSetKeyEntry(alias: String?, key: java.security.Key?, password: CharArray?, chain: Array<out java.security.cert.Certificate>?) {}
        override fun engineSetKeyEntry(alias: String?, key: ByteArray?, chain: Array<out java.security.cert.Certificate>?) {}
        override fun engineSetCertificateEntry(alias: String?, cert: java.security.cert.Certificate?) {}
        override fun engineDeleteEntry(alias: String?) {}
        override fun engineAliases(): java.util.Enumeration<String> = java.util.Collections.enumeration(listOf("rokbot_cred_key_v1"))
        override fun engineContainsAlias(alias: String?): Boolean = true
        override fun engineSize(): Int = 1
        override fun engineIsKeyEntry(alias: String?): Boolean = true
        override fun engineIsCertificateEntry(alias: String?): Boolean = false
        override fun engineGetCertificateAlias(cert: java.security.cert.Certificate?): String? = null
        override fun engineStore(stream: java.io.OutputStream?, password: CharArray?) {}
        override fun engineLoad(stream: java.io.InputStream?, password: CharArray?) {}
    }

    class TestAesKeyGeneratorSpi : KeyGeneratorSpi() {
        companion object {
            @Volatile var sharedKey: SecretKey? = null
        }
        override fun engineInit(random: java.security.SecureRandom?) {}
        override fun engineInit(params: java.security.spec.AlgorithmParameterSpec?, random: java.security.SecureRandom?) {}
        override fun engineInit(keysize: Int, random: java.security.SecureRandom?) {}
        override fun engineGenerateKey(): SecretKey = sharedKey!!
    }

    // ---- 1. P1 #3: MainActivity configuration-change resilience ----

    @Test
    fun `P1-3 MainActivity preserves VoiceCallSessionController and WorkbenchWebViewCache across config changes and clears consumed intent`() {
        val launchIntent = Intent(Intent.ACTION_VIEW, Uri.parse("rokbot-local://agent/main?voice=1")).apply {
            putExtra("extra_start_voice_call", true)
        }
        val controller = Robolectric.buildActivity(MainActivity::class.java, launchIntent)
        val activity = controller.create().start().resume().get()
        Shadows.shadowOf(Looper.getMainLooper()).idle()

        // 1. Consumed deep-link intent is cleared after onCreate handling
        assertNull("Consumed intent data must be cleared", activity.intent.data)
        assertNull("Consumed intent action must be cleared", activity.intent.action)
        assertFalse("Consumed intent extras must be cleared", activity.intent.hasExtra("extra_start_voice_call"))

        // 2. Active voice call & workbench WebView cache survive Activity-recreating config change (e.g., locale)
        val vmController = activity.voiceCallController
        val agent = AgentSummary(id = "main", name = "Main Bot")
        vmController.startOrExpandCall(agent, listOf(agent), "https://host.example.test", callId = "call-cfg-1")
        assertTrue(vmController.hasActiveCall)

        activity.workbenchWebViewCache.ensureGateway("https://host.example.test", "https://host.example.test|alice|dev")
        activity.workbenchWebViewCache.put(
            CachedWorkbenchEntry(
                tabId = "coding-workbench",
                contextWrapper = MutableContextWrapper(activity),
                webView = WebView(activity),
                callbacks = WorkbenchWebViewCallbacks(),
                gatewayUrl = "https://host.example.test",
                pluginId = "coding-workbench",
                targetKey = "m1"
            )
        )
        assertNotNull(activity.workbenchWebViewCache.get("coding-workbench"))

        // Put a stale deep link on intent and force Activity recreation via a locale configuration change
        activity.intent = Intent(Intent.ACTION_VIEW, Uri.parse("rokbot://connect?url=https://stale.example.test"))
        val localeConfig = Configuration(activity.resources.configuration).apply {
            setLocale(Locale.JAPAN)
        }
        controller.configurationChange(localeConfig)
        Shadows.shadowOf(Looper.getMainLooper()).idle()

        val recreated = controller.get()
        assertNotNull(recreated)
        assertNotSame("Locale change should recreate MainActivity to verify savedInstanceState resilience", activity, recreated)
        assertSame(
            "VoiceCallSessionController must be retained in ViewModel across config changes",
            vmController,
            recreated.voiceCallController
        )
        assertTrue(recreated.voiceCallController.hasActiveCall)
        assertEquals("call-cfg-1", recreated.voiceCallController.activeCallId)
        assertNotNull(
            "WorkbenchWebViewCache must not be destroyed when isChangingConfigurations is true",
            recreated.workbenchWebViewCache.get("coding-workbench")
        )

        val pendingField = MainActivity::class.java.getDeclaredField("pendingDeepLink").apply { isAccessible = true }
        val pendingFlow = pendingField.get(recreated) as kotlinx.coroutines.flow.MutableStateFlow<*>
        assertNull("Config-change recreation (savedInstanceState != null) must not replay stale intent", pendingFlow.value)

        // 3. Permanent destroy (!isChangingConfigurations) clears WorkbenchWebViewCache & ViewModel session
        controller.pause().stop().destroy()
        Shadows.shadowOf(Looper.getMainLooper()).idle()
        assertNull(recreated.workbenchWebViewCache.get("coding-workbench"))
        assertFalse(recreated.voiceCallController.hasActiveCall)
    }

    @Test
    fun `P1-3 MainActivity manifest configChanges and paired backstack isolation wiring`() {
        val ai = context.packageManager.getActivityInfo(
            android.content.ComponentName(context, MainActivity::class.java),
            0
        )
        val expectedMask = ActivityInfo.CONFIG_ORIENTATION or
            ActivityInfo.CONFIG_SCREEN_SIZE or
            ActivityInfo.CONFIG_SCREEN_LAYOUT or
            ActivityInfo.CONFIG_SMALLEST_SCREEN_SIZE or
            ActivityInfo.CONFIG_KEYBOARD or
            ActivityInfo.CONFIG_KEYBOARD_HIDDEN
        assertEquals(
            "MainActivity must declare orientation/screenSize/screenLayout/smallestScreenSize/keyboard/keyboardHidden configChanges",
            expectedMask,
            ai.configChanges and expectedMask
        )

        val mainSrc = resolveAppMainFile("src/main/kotlin/dev/rokbot/app/MainActivity.kt").readText()
        assertTrue(mainSrc.contains("if (savedInstanceState == null)"))
        assertTrue(mainSrc.contains("if (!isChangingConfigurations)"))
        assertTrue(mainSrc.contains("key(pairingGeneration) { rememberNavController() }"))
        assertTrue(mainSrc.contains("LaunchedEffect(navController)"))
    }

    // ---- 2. P1 #4: UpdateDownloadService tracks sLatestStartId ----

    class RecordingUpdateDownloadService : UpdateDownloadService() {
        val stoppedStartIds = mutableListOf<Int>()
        override fun stopServiceWithStartId(startId: Int) {
            synchronized(stoppedStartIds) {
                stoppedStartIds.add(startId)
            }
            super.stopServiceWithStartId(startId)
        }
    }

    @Test
    fun `P1-4 UpdateDownloadService tracks sLatestStartId and stops with latest startId after overlapping intents`() {
        val server = MockWebServer()
        val releaseDownloadLatch = CountDownLatch(1)
        val downloadStartedLatch = CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                downloadStartedLatch.countDown()
                releaseDownloadLatch.await(3, TimeUnit.SECONDS)
                return MockResponse()
                    .setResponseCode(200)
                    .setBody("test")
            }
        }
        server.start()

        val fakeBaseApk = File.createTempFile("wave62-base-", ".apk").apply { writeBytes(byteArrayOf(1, 2, 3)) }
        val prevSourceDir = context.applicationInfo.sourceDir
        context.applicationInfo.sourceDir = fakeBaseApk.absolutePath

        val pendingField = UpdateDownloadService::class.java.getDeclaredField("sPendingInfo").apply { isAccessible = true }
        val runningField = UpdateDownloadService::class.java.getDeclaredField("sRunning").apply { isAccessible = true }
        val latestField = UpdateDownloadService::class.java.getDeclaredField("sLatestStartId").apply { isAccessible = true }

        try {
            context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
                .edit().putBoolean("autoDownloadUpdates", true).commit()

            val svc = Robolectric.buildService(RecordingUpdateDownloadService::class.java).create().get()

            // Null info when not running -> stops immediately with that startId
            pendingField.set(null, null)
            runningField.set(null, false)
            assertEquals(Service.START_NOT_STICKY, svc.onStartCommand(Intent(context, RecordingUpdateDownloadService::class.java), 0, 7))
            assertEquals(listOf(7), svc.stoppedStartIds.toList())
            svc.stoppedStartIds.clear()

            // Non-null info -> startId=10 launches background worker, overlapping 11 & 12 update sLatestStartId.
            // Expected SHA-256 "0".repeat(64) mismatches "test" -> fatal SHA-256 error exits immediately without retry backoff.
            val ctor = UpdateManager.UpdateManifestInfo::class.java.declaredConstructors.first { it.parameterCount == 22 }
                .apply { isAccessible = true }
            val info = ctor.newInstance(
                "0.2.0", 1L, "abc", "cert",
                "0.2.1", 2L, "0.2.1", "", "", "", "",
                "0".repeat(64), server.url("/app.apk").toString(), 4L,
                false, "", "", -1L, false, null, server.url("/android.json").toString(), "{}"
            ) as UpdateManager.UpdateManifestInfo
            pendingField.set(null, info)

            assertEquals(Service.START_NOT_STICKY, svc.onStartCommand(Intent(context, RecordingUpdateDownloadService::class.java), 0, 10))
            assertTrue("Download worker must start", downloadStartedLatch.await(3, TimeUnit.SECONDS))

            assertEquals(Service.START_NOT_STICKY, svc.onStartCommand(Intent(context, RecordingUpdateDownloadService::class.java), 0, 11))
            assertEquals(Service.START_NOT_STICKY, svc.onStartCommand(Intent(context, RecordingUpdateDownloadService::class.java), 0, 12))
            assertEquals(12, latestField.getInt(null))

            releaseDownloadLatch.countDown()
            val deadline = System.currentTimeMillis() + 5_000L
            while (System.currentTimeMillis() < deadline) {
                val stopped = synchronized(svc.stoppedStartIds) { svc.stoppedStartIds.toList() }
                if (stopped.isNotEmpty()) break
                Thread.sleep(20L)
            }
            Shadows.shadowOf(Looper.getMainLooper()).idle()
            assertEquals(
                "Service must stop using latest startId (12), not stale initial startId (10)",
                listOf(12),
                svc.stoppedStartIds.toList()
            )
            assertFalse(runningField.getBoolean(null))
        } finally {
            releaseDownloadLatch.countDown()
            runningField.set(null, false)
            pendingField.set(null, null)
            latestField.setInt(null, 0)
            context.applicationInfo.sourceDir = prevSourceDir
            fakeBaseApk.delete()
            server.shutdown()
        }
    }

    // ---- 3. P2 #4: VoiceCallService notification updates on call transfer ----

    @Test
    fun `P2-4 VoiceCallService updates notification on call transfer and VoiceCallOverlay keys on currentAgent`() {
        Shadows.shadowOf(context as Application).grantPermissions(Manifest.permission.RECORD_AUDIO)
        val svc = Robolectric.buildService(VoiceCallService::class.java).create().get()
        val startedAt = System.currentTimeMillis()

        val startIntent = Intent(context, VoiceCallService::class.java).apply {
            action = VoiceCallService.ACTION_START
            putExtra("agentId", "main")
            putExtra("agentName", "Main Bot")
            putExtra("startedAtMs", startedAt)
        }
        svc.onStartCommand(startIntent, 0, 1)
        val firstNotif = Shadows.shadowOf(svc).lastForegroundNotification
        assertNotNull(firstNotif)
        assertTrue(
            firstNotif.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString()?.contains("Main Bot") == true
        )

        val transferIntent = Intent(context, VoiceCallService::class.java).apply {
            action = VoiceCallService.ACTION_UPDATE
            putExtra("agentId", "coder")
            putExtra("agentName", "Coder Bot")
            putExtra("statusText", "Voice call active")
            putExtra("muted", false)
            putExtra("caption", "Transferred greeting")
            putExtra("startedAtMs", startedAt)
        }
        svc.onStartCommand(transferIntent, 0, 2)
        val updatedNotif = Shadows.shadowOf(svc).lastForegroundNotification
        assertNotNull(updatedNotif)
        val updatedTitle = updatedNotif.extras.getCharSequence(Notification.EXTRA_TITLE)?.toString().orEmpty()
        assertTrue("Notification title must reflect transferred agent name: $updatedTitle", updatedTitle.contains("Coder Bot"))
        assertFalse(updatedTitle.contains("Main Bot"))

        val overlaySrc = resolveAppMainFile("src/main/kotlin/dev/rokbot/app/ui/chat/VoiceCallOverlay.kt").readText()
        assertTrue(
            overlaySrc.contains(
                "LaunchedEffect(isMuted, phase, hasPermission, latestBotCaption, currentAgent.id, currentAgent.name)"
            )
        )
        val effectStart = overlaySrc.indexOf("LaunchedEffect(isMuted, phase, hasPermission, latestBotCaption, currentAgent.id, currentAgent.name)")
        val effectEnd = overlaySrc.indexOf("LaunchedEffect(phase)", startIndex = effectStart)
        assertTrue(effectStart > 0 && effectEnd > effectStart)
        val effectBody = overlaySrc.substring(effectStart, effectEnd)
        assertTrue(effectBody.contains("currentAgent.id"))
        assertTrue(effectBody.contains("currentAgent.name.ifBlank { currentAgent.id }"))
    }

    // ---- 4. P2 #5: RokBotStatusWidgetProvider passes userKey to HostKeyHelper.hostId ----

    @Test
    fun `P2-5 RokBotStatusWidgetProvider isolates widget roster cache by userKey matching ChatRepository`() {
        val gateway = "https://shared-widget.example.test"
        val aliceHostId = HostKeyHelper.hostId(gateway, "", "uid-alice")
        val bobHostId = HostKeyHelper.hostId(gateway, "", "uid-bob")
        val carolHostId = HostKeyHelper.hostId(gateway, "", "carol")
        assertNotEquals(aliceHostId, bobHostId)
        assertNotEquals(aliceHostId, carolHostId)

        ColdStartRosterCache.writeSync(
            context = context,
            snapshot = ColdStartRosterSnapshot(
                hostId = aliceHostId,
                agents = listOf(AgentSummary(id = "alice-bot", name = "Alice Assistant")),
                hostSettings = HostSettings()
            )
        )
        ColdStartRosterCache.writeSync(
            context = context,
            snapshot = ColdStartRosterSnapshot(
                hostId = bobHostId,
                agents = listOf(AgentSummary(id = "bob-bot", name = "Bob Assistant")),
                hostSettings = HostSettings()
            )
        )
        ColdStartRosterCache.writeSync(
            context = context,
            snapshot = ColdStartRosterSnapshot(
                hostId = carolHostId,
                agents = listOf(AgentSummary(id = "carol-bot", name = "Carol Assistant")),
                hostSettings = HostSettings()
            )
        )

        val appWidgetManager = AppWidgetManager.getInstance(context)
        val shadowWidgetMgr = Shadows.shadowOf(appWidgetManager)
        val aliceWidgetId = shadowWidgetMgr.createWidget(RokBotStatusWidgetProvider::class.java, R.layout.rokbot_status_widget)
        val bobWidgetId = shadowWidgetMgr.createWidget(RokBotStatusWidgetProvider::class.java, R.layout.rokbot_status_widget)
        val carolWidgetId = shadowWidgetMgr.createWidget(RokBotStatusWidgetProvider::class.java, R.layout.rokbot_status_widget)
        val provider = RokBotStatusWidgetProvider()

        seedPairedCredentials(gateway, "tok-alice", deviceId = "", username = "alice", userId = "uid-alice")
        provider.onUpdate(context, appWidgetManager, intArrayOf(aliceWidgetId))
        val aliceTitle = shadowWidgetMgr.getViewFor(aliceWidgetId).findViewById<TextView>(R.id.widget_bot_name)?.text?.toString()
        assertEquals("Alice Assistant", aliceTitle)

        seedPairedCredentials(gateway, "tok-bob", deviceId = "", username = "bob", userId = "uid-bob")
        provider.onUpdate(context, appWidgetManager, intArrayOf(bobWidgetId))
        val bobTitle = shadowWidgetMgr.getViewFor(bobWidgetId).findViewById<TextView>(R.id.widget_bot_name)?.text?.toString()
        assertEquals("Bob Assistant", bobTitle)

        // Fallback to accountUsername when accountUserId is blank
        seedPairedCredentials(gateway, "tok-carol", deviceId = "", username = "carol", userId = "")
        provider.onUpdate(context, appWidgetManager, intArrayOf(carolWidgetId))
        val carolTitle = shadowWidgetMgr.getViewFor(carolWidgetId).findViewById<TextView>(R.id.widget_bot_name)?.text?.toString()
        assertEquals("Carol Assistant", carolTitle)
    }

    // ---- 5. P2 #6: ChatRepository.pairWithHost clears caches on Host switch / re-pair ----

    @Test
    fun `P2-6 pairWithHost clears WidgetDeckStore, VoiceCallCrashJournal, and persistent WebView and media caches on Host switch or re-pair`() = runBlocking {
        val installedProvider = installTestAndroidKeyStoreProvider()
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java).allowMainThreadQueries().build()
        val hostBServer = MockWebServer()
        hostBServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when {
                    request.path?.startsWith("/connect/login") == true -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody(
                            """
                            {
                              "token": "tok_hostb_1234567890abcdef",
                              "deviceId": "dev-host-b",
                              "user": { "id": "uid-bob", "username": "bob", "displayName": "Bob", "role": "member" }
                            }
                            """.trimIndent()
                        )
                    request.path?.startsWith("/api/local/status") == true -> MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody("""{"needsModel":false}""")
                    else -> MockResponse().setResponseCode(200).setBody("{}")
                }
            }
        }
        hostBServer.start()

        var repo: ChatRepository? = null
        try {
            val hostAUrl = "https://host-a.example.test"
            seedPairedCredentials(hostAUrl, "tok-host-a", deviceId = "dev-host-a", username = "alice", userId = "uid-alice")

            val api = HostApiService(context, OkHttpClient(), gatewayUrlProvider = { Storage.getGatewayUrl(context) })
            val stream = HostEventStream(context, OkHttpClient()) { Storage.getGatewayUrl(context) }
            val createdRepo = ChatRepository(context, api, stream, db)
            repo = createdRepo

            // Seed all caches for Host A
            WidgetDeckStore.save(
                context,
                WidgetDeckSnapshot(
                    isPaired = true,
                    items = listOf(WidgetDeckItem(agentId = "main", name = "Host A Bot"))
                )
            )
            assertNotNull(WidgetDeckStore.load(context))

            val hostAId = createdRepo.refreshHostId()
            VoiceCallCrashJournal.checkpoint(
                context,
                VoiceCallCrashJournalEntry(
                    hostId = hostAId,
                    agentId = "main",
                    agentName = "Host A Bot",
                    callId = "call-a",
                    startedAtMs = 1000L,
                    lastCheckpointAtMs = 2000L,
                    turns = listOf(VoiceCallTurn("user", "Secret Host A turn"))
                )
            )
            assertNotNull(VoiceCallCrashJournal.readPending(context, hostAId))

            val memoKey = buildVoiceMemoTranscriptCacheKey(hostAUrl, "main", AttachmentRef(path = "/secret.m4a"))
            VoiceMemoTranscriptCache.put(memoKey, "Host A secret transcript")
            InlineFaviconCache.seedFromDataUrl(
                "https://host-a.internal/app",
                "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII="
            )
            val sharedDir = File(context.cacheDir, "shared_images").apply { mkdirs() }
            File(sharedDir, "host_a_preview.png").writeText("host-a-bytes")
            val mediaKey = MediaDiskCache.stableMediaCacheKey(hostAId, "main", "/secret.png", "full")
            MediaDiskCache.putImageBytes(context, mediaKey, byteArrayOf(1, 2, 3, 4), "image/png")

            val beforeEpoch = createdRepo.accountSwitchEpoch.value
            val pairRes = createdRepo.pairWithHost(hostBServer.url("/").toString(), username = "bob", password = "pw")
            Shadows.shadowOf(Looper.getMainLooper()).idle()

            assertTrue("pairWithHost must succeed: ${pairRes.exceptionOrNull()}", pairRes.isSuccess)
            assertEquals(beforeEpoch + 1L, createdRepo.accountSwitchEpoch.value)
            assertNull("WidgetDeckStore must be cleared on Host switch", WidgetDeckStore.load(context))
            assertNull("VoiceCallCrashJournal must be cleared on Host switch", VoiceCallCrashJournal.readPending(context, hostAId))
            assertNull("VoiceMemoTranscriptCache must be cleared", VoiceMemoTranscriptCache.get(memoKey))
            assertFalse("InlineFaviconCache must be cleared", InlineFaviconCache.hasFreshEntry("https://host-a.internal"))
            assertFalse("shared_images must be deleted", File(context.cacheDir, "shared_images").exists())
            assertNull("MediaDiskCache must be cleared", MediaDiskCache.peekImageFile(context, mediaKey))
        } finally {
            repo?.closeAndAwait()
            hostBServer.shutdown()
            db.close()
            if (installedProvider) {
                Security.removeProvider("AndroidKeyStore")
            }
        }
    }
}
