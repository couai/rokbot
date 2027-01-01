package dev.rokbot.app

import android.Manifest
import android.app.Application
import android.app.Notification
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.model.BotToolPermissions
import dev.rokbot.app.data.model.ConnectorInfo
import dev.rokbot.app.data.model.QuickPhrase
import dev.rokbot.app.data.model.SuggestionSettings
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.connectors.BotToolPolicyState
import dev.rokbot.app.ui.settings.QuickPhraseReorderController
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.VoiceCallService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.UnconfinedTestDispatcher
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave58AndroidHardeningTest {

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
        VoiceCallService.setActionListener(null)
    }

    @After
    fun tearDown() {
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        Storage.clearCredentials(context)
        resetCachedToken()
        VoiceCallService.setActionListener(null)
        Dispatchers.resetMain()
    }

    private fun resetCachedToken() {
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, null)
        plainField.set(null, null)
    }

    private fun seedPairedCredentials(gatewayUrl: String, token: String) {
        val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
        prefs.edit()
            .putString("gateway_url", gatewayUrl)
            .putString("device_id", "dev-wave58")
            .putString("username", "alice")
            .putString("device_token_enc", "test-cipher-$token")
            .commit()
        Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply {
            isAccessible = true
            set(null, "test-cipher-$token")
        }
        Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply {
            isAccessible = true
            set(null, token)
        }
    }

    // ---- 1. P1: QuickPhraseReorderController live-list drag-to-reorder & rollback ----

    @Test
    fun `QuickPhraseReorderController swaps across multiple steps using live state and commits against start snapshot`() {
        val initial = SuggestionSettings(
            quickPhrases = listOf(
                QuickPhrase("p1", "Continue"),
                QuickPhrase("p2", "Summarize"),
                QuickPhrase("p3", "Explain"),
                QuickPhrase("p4", "Verify")
            )
        )
        val controller = QuickPhraseReorderController()
        val rowStepPx = 100f

        controller.onDragStart("p1", initial)
        assertEquals("p1", controller.draggingPhraseId)
        assertEquals(initial, controller.dragStartSnapshot)

        // Step 1: drag p1 down past p2 -> [p2, p1, p3, p4]
        val step1 = controller.onVerticalDrag("p1", initial, dragAmount = 70f, rowStepPx = rowStepPx)
        assertTrue(step1.swapped)
        val afterStep1 = step1.updatedSettings!!
        assertEquals(listOf("p2", "p1", "p3", "p4"), afterStep1.quickPhrases.map { it.id })

        // Step 2: drag p1 down past p3 -> [p2, p3, p1, p4]
        // Even if caller passes stale initial settings, controller tracks live working order,
        // and when live updated settings are passed, both agree.
        val step2 = controller.onVerticalDrag("p1", afterStep1, dragAmount = 100f, rowStepPx = rowStepPx)
        assertTrue(step2.swapped)
        val afterStep2 = step2.updatedSettings!!
        assertEquals(listOf("p2", "p3", "p1", "p4"), afterStep2.quickPhrases.map { it.id })

        // Step 3: drag p1 slightly back up -> [p2, p1, p3, p4]
        val step3 = controller.onVerticalDrag("p1", afterStep2, dragAmount = -110f, rowStepPx = rowStepPx)
        assertTrue(step3.swapped)
        val afterStep3 = step3.updatedSettings!!
        assertEquals(listOf("p2", "p1", "p3", "p4"), afterStep3.quickPhrases.map { it.id })

        // Commit even if onDragEnd is passed a stale snapshot from before recomposition
        val plan = controller.onDragEnd(initial)
        assertNotNull(plan)
        assertEquals(listOf("p2", "p1", "p3", "p4"), plan!!.reordered.map { it.id })
        assertEquals(initial, plan.rollbackSnapshot)
        assertNull(controller.draggingPhraseId)
        assertNull(controller.dragStartSnapshot)
    }

    @Test
    fun `QuickPhraseReorderController returns null commit plan when order unchanged and restores snapshot on cancel or API failure`() = runBlocking {
        val initial = SuggestionSettings(
            quickPhrases = listOf(
                QuickPhrase("p1", "First"),
                QuickPhrase("p2", "Second"),
                QuickPhrase("p3", "Third")
            )
        )
        val controller = QuickPhraseReorderController()

        // Drag down then back to original position -> no-op commit
        controller.onDragStart("p1", initial)
        val down = controller.onVerticalDrag("p1", initial, dragAmount = 80f, rowStepPx = 100f)
        assertTrue(down.swapped)
        val backUp = controller.onVerticalDrag("p1", down.updatedSettings!!, dragAmount = -100f, rowStepPx = 100f)
        assertTrue(backUp.swapped)
        assertNull(controller.onDragEnd(backUp.updatedSettings!!))

        // Drag cancel returns exact start snapshot
        controller.onDragStart("p2", initial)
        controller.onVerticalDrag("p2", initial, dragAmount = 80f, rowStepPx = 100f)
        assertEquals(initial, controller.onDragCancel())

        // API failure during commit rolls local settings back to dragStartSnapshot
        val server = MockWebServer()
        server.enqueue(MockResponse().setResponseCode(500).setBody("""{"error":"boom"}"""))
        server.start()
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
        val baseUrl = server.url("/").toString().trimEnd('/')
        val api = HostApiService(context, OkHttpClient(), gatewayUrlProvider = { baseUrl }, tokenProvider = { "tok-w58" })
        val stream = HostEventStream(context, OkHttpClient()) { baseUrl }
        try {
            seedPairedCredentials(baseUrl, "tok-w58")
            val repo = ChatRepository(context, api, stream, db)
            repo.updateSuggestionSettingsLocal(initial)

            controller.onDragStart("p1", repo.homeState.value.suggestionSettings)
            val moved = controller.onVerticalDrag(
                "p1",
                repo.homeState.value.suggestionSettings,
                dragAmount = 180f,
                rowStepPx = 100f
            )
            assertTrue(moved.swapped)
            repo.updateSuggestionSettingsLocal(moved.updatedSettings!!)
            assertEquals(listOf("p2", "p3", "p1"), repo.homeState.value.suggestionSettings.quickPhrases.map { it.id })

            val plan = controller.onDragEnd(repo.homeState.value.suggestionSettings)!!
            val res = runCatching { repo.api.reorderQuickPhrases(plan.reordered.map { it.id }) }
            assertTrue(res.isFailure)
            repo.updateSuggestionSettingsLocal(plan.rollbackSnapshot)
            assertEquals(initial, repo.homeState.value.suggestionSettings)
        } finally {
            stream.stop()
            db.close()
            server.shutdown()
        }
    }

    // ---- 2. P2: BotToolPolicyDock selectedBotId async race rejection ----

    @Test
    fun `BotToolPolicyState rejects stale load and save completions after selectedBotId switches`() {
        val policyA = BotToolPermissions(
            agentId = "bot-a",
            defaultLevel = "allow",
            tools = mapOf("exec" to "deny")
        )
        val policyB = BotToolPermissions(
            agentId = "bot-b",
            defaultLevel = "ask",
            tools = mapOf("http_request" to "allow")
        )
        val installedConnector = ConnectorInfo(id = "github", name = "GitHub", installed = true)

        var state = BotToolPolicyState(selectedBotId = "bot-a").beginLoad("bot-a")
        assertTrue(state.loading)

        // User starts saving Bot A, then immediately switches to Bot B before load/save resolve
        val optimisticA = policyA.copy(defaultLevel = "deny")
        state = state.beginSave("bot-a", optimisticA)
        assertTrue(state.saving)

        state = state.selectBot("bot-b")
        assertEquals("bot-b", state.selectedBotId)
        assertEquals(BotToolPermissions(agentId = "bot-b"), state.policy)
        assertFalse("Bot B must not inherit Bot A's saving flag", state.saving)
        assertFalse(state.loading)
        assertNull(state.statusText)

        state = state.beginLoad("bot-b")
        assertTrue(state.loading)

        // Delayed Bot A load arrives -> must NOT overwrite Bot B's policy or clear Bot B's loading spinner
        state = state.completeLoad(
            targetBotId = "bot-a",
            permsResult = Result.success(policyA),
            connectorsResult = Result.success(listOf(installedConnector))
        )
        state = state.finishLoadIfCurrent("bot-a")
        assertEquals("bot-b", state.policy.agentId)
        assertEquals("ask", state.policy.defaultLevel)
        assertTrue("Bot A load completion must not clear Bot B loading", state.loading)
        assertEquals(listOf(installedConnector), state.connectors)

        // User triggers save on Bot B while Bot A's save is still in flight
        val optimisticB = policyB.copy(defaultLevel = "allow")
        state = state.beginSave("bot-b", optimisticB)
        assertTrue(state.saving)

        // Delayed Bot A save failure arrives -> must clear bot-a saving bit WITHOUT clobbering Bot B
        state = state.completeSave(
            targetBotId = "bot-a",
            previousPolicy = policyA,
            result = Result.failure(IllegalStateException("timeout on bot-a")),
            successLabel = "Default Policy: deny",
            failureFallback = "Failed to save policy"
        )
        assertEquals(optimisticB, state.policy)
        assertTrue(state.saving)
        assertNull(state.statusText)
        assertFalse("bot-a" in state.savingBotIds)

        // Delayed Bot A save success likewise cannot overwrite Bot B
        state = state.completeSave(
            targetBotId = "bot-a",
            previousPolicy = policyA,
            result = Result.success(optimisticA),
            successLabel = "Default Policy: deny",
            failureFallback = "Failed to save policy"
        )
        assertEquals(optimisticB, state.policy)
        assertNull(state.statusText)

        // Bot B's own load and save complete normally
        state = state.completeLoad(
            targetBotId = "bot-b",
            permsResult = Result.success(policyB),
            connectorsResult = Result.success(listOf(installedConnector))
        )
        assertFalse(state.loading)
        assertEquals(policyB, state.policy)

        val savedB = policyB.copy(defaultLevel = "allow")
        state = state.completeSave(
            targetBotId = "bot-b",
            previousPolicy = policyB,
            result = Result.success(savedB),
            successLabel = "Default Policy: allow",
            failureFallback = "Failed to save policy"
        )
        assertEquals(savedB, state.policy)
        assertFalse(state.saving)
        assertEquals("Default Policy: allow", state.statusText)
    }

    // ---- 3. P2: VoiceCallService RECORD_AUDIO check & no 2-arg fallback on API >= 30 ----

    @Test
    fun `VoiceCallService skips foreground start and stops cleanly when RECORD_AUDIO is denied on API 34`() {
        val app = context as Application
        val shadowApp = Shadows.shadowOf(app)
        shadowApp.denyPermissions(Manifest.permission.RECORD_AUDIO)

        // Static start() must not call startForegroundService when RECORD_AUDIO is denied
        VoiceCallService.start(context, "bot-1", "Nova", 1_700_000_000_000L)
        assertNull(
            "startCompat must not invoke startForegroundService without RECORD_AUDIO on API >= 30",
            shadowApp.nextStartedService
        )

        // Direct onStartCommand() must stop cleanly without invoking startForeground
        val svcController = Robolectric.buildService(VoiceCallService::class.java).create()
        val svc = svcController.get()
        val startIntent = Intent(context, VoiceCallService::class.java).apply {
            action = VoiceCallService.ACTION_START
            putExtra("agentId", "bot-1")
            putExtra("agentName", "Nova")
        }
        svc.onStartCommand(startIntent, 0, 1)

        val shadowSvc = Shadows.shadowOf(svc)
        assertNull(
            "VoiceCallService must not call startForeground when RECORD_AUDIO is denied on API >= 30",
            shadowSvc.lastForegroundNotification
        )
        assertTrue(
            "VoiceCallService must stopSelf cleanly when RECORD_AUDIO is denied on API >= 30",
            shadowSvc.isStoppedBySelf
        )
    }

    @Test
    fun `VoiceCallService starts microphone FGS when RECORD_AUDIO granted and never falls back to 2-arg startForeground on SecurityException on API 34`() {
        val app = context as Application
        val shadowApp = Shadows.shadowOf(app)
        shadowApp.grantPermissions(Manifest.permission.RECORD_AUDIO)

        VoiceCallService.start(context, "bot-1", "Nova", 1_700_000_000_000L)
        assertNotNull(shadowApp.nextStartedService)

        val svcController = Robolectric.buildService(RecordingVoiceCallService::class.java).create()
        val svc = svcController.get()
        RecordingVoiceCallService.reset()
        val startIntent = Intent(context, RecordingVoiceCallService::class.java).apply {
            action = VoiceCallService.ACTION_START
            putExtra("agentId", "bot-1")
            putExtra("agentName", "Nova")
        }
        svc.onStartCommand(startIntent, 0, 1)

        val shadowSvc = Shadows.shadowOf(svc)
        assertNotNull(shadowSvc.lastForegroundNotification)
        assertEquals(
            listOf(ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE),
            RecordingVoiceCallService.typedCalls.toList()
        )
        assertEquals(0, RecordingVoiceCallService.legacyCalls.get())
        assertFalse(shadowSvc.isStoppedBySelf)

        // Simulate SecurityException inside 3-arg startForeground on API 34
        ThrowingVoiceCallService.twoArgCalls.set(0)
        val failingSvcController = Robolectric.buildService(ThrowingVoiceCallService::class.java).create()
        val failingSvc = failingSvcController.get()
        failingSvc.onStartCommand(startIntent, 0, 2)

        assertEquals(
            "API >= 30 SecurityException catch must never call 2-arg startForeground fallback",
            0,
            ThrowingVoiceCallService.twoArgCalls.get()
        )
        assertTrue(
            "SecurityException catch must stopSelf cleanly to avoid ForegroundServiceDidNotStartInTimeException",
            Shadows.shadowOf(failingSvc).isStoppedBySelf
        )
    }

    @Test
    @Config(sdk = [29])
    fun `VoiceCallService preserves 2-arg startForeground on pre-R API 29`() {
        val app = context as Application
        Shadows.shadowOf(app).denyPermissions(Manifest.permission.RECORD_AUDIO)

        RecordingVoiceCallService.reset()
        val svcController = Robolectric.buildService(RecordingVoiceCallService::class.java).create()
        val svc = svcController.get()
        val startIntent = Intent(context, RecordingVoiceCallService::class.java).apply {
            action = VoiceCallService.ACTION_START
            putExtra("agentId", "bot-1")
            putExtra("agentName", "Nova")
        }
        svc.onStartCommand(startIntent, 0, 1)

        val shadowSvc = Shadows.shadowOf(svc)
        assertNotNull(shadowSvc.lastForegroundNotification)
        assertTrue(RecordingVoiceCallService.typedCalls.isEmpty())
        assertEquals(1, RecordingVoiceCallService.legacyCalls.get())
        assertFalse(shadowSvc.isStoppedBySelf)
    }

    class RecordingVoiceCallService : VoiceCallService() {
        companion object {
            val typedCalls = mutableListOf<Int>()
            val legacyCalls = AtomicInteger(0)

            fun reset() {
                typedCalls.clear()
                legacyCalls.set(0)
            }
        }

        override fun startForegroundWithType(id: Int, notification: Notification, foregroundServiceType: Int) {
            typedCalls.add(foregroundServiceType)
            super.startForegroundWithType(id, notification, foregroundServiceType)
        }

        override fun startForegroundLegacy(id: Int, notification: Notification) {
            legacyCalls.incrementAndGet()
            super.startForegroundLegacy(id, notification)
        }
    }

    class ThrowingVoiceCallService : VoiceCallService() {
        companion object {
            val twoArgCalls = AtomicInteger(0)
        }

        override fun startForegroundWithType(id: Int, notification: Notification, foregroundServiceType: Int) {
            throw SecurityException("Not allowed to start microphone FGS from background")
        }

        override fun startForegroundLegacy(id: Int, notification: Notification) {
            twoArgCalls.incrementAndGet()
            super.startForegroundLegacy(id, notification)
        }
    }
}
