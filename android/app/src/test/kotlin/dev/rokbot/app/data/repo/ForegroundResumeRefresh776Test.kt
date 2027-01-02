package dev.rokbot.app.data.repo

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.RokBotApp
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.nativeapp.AppContextHolder
import dev.rokbot.nativeapp.NotificationService
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ForegroundResumeRefresh776Test {

    private lateinit var context: Context
    private lateinit var db: LocalCacheDb

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("rokbot_native", Context.MODE_PRIVATE).edit().clear().commit()
        resetCachedToken()
        setAppForegroundCount(1)
        AppContextHolder.setAgentCompletionPushListener(null)
        db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
    }

    @After
    fun tearDown() {
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        AppContextHolder.setAgentCompletionPushListener(null)
        setAppForegroundCount(0)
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

    private fun setAppForegroundCount(count: Int) {
        val field = AppContextHolder::class.java.getDeclaredField("sStartedCount").apply { isAccessible = true }
        field.setInt(null, count)
    }

    private fun seedPairedCredentials(gatewayUrl: String, token: String) {
        val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
        val fakeCipher = "test-cipher-$token"
        prefs.edit()
            .putString("token", fakeCipher)
            .putString("gatewayUrl", gatewayUrl)
            .putString("deviceId", "dev-776")
            .commit()
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, fakeCipher)
        plainField.set(null, token)
    }

    private fun jsonOk(body: String): MockResponse = MockResponse()
        .setResponseCode(200)
        .addHeader("Content-Type", "application/json")
        .setBody(body)

    @Test
    fun `foreground resume helpers preserve cold start and retry contracts`() {
        assertEquals(listOf(500L, 500L, 500L, 1_500L, 3_000L), FOREGROUND_RETRY_DELAYS_MS.toList())

        assertFalse(didGatewayChange(null, "http://127.0.0.1:41000"))
        assertFalse(didGatewayChange("", "http://127.0.0.1:41000"))
        assertFalse(didGatewayChange("http://127.0.0.1:41000", "http://127.0.0.1:41000"))
        assertTrue(didGatewayChange("http://127.0.0.1:41000", "http://127.0.0.1:42000"))

        assertFalse(shouldTriggerForegroundRetry(homeOk = true, chatOk = true, hasActiveChat = true))
        assertFalse(shouldTriggerForegroundRetry(homeOk = true, chatOk = false, hasActiveChat = false))
        assertTrue(shouldTriggerForegroundRetry(homeOk = false, chatOk = true, hasActiveChat = true))
        assertTrue(shouldTriggerForegroundRetry(homeOk = true, chatOk = false, hasActiveChat = true))

        assertTrue(shouldShowForegroundSyncIndicator(true, isOffline = false, isManualReconnecting = false, reconnectErrorMessage = null))
        assertFalse(shouldShowForegroundSyncIndicator(false, isOffline = false, isManualReconnecting = false, reconnectErrorMessage = null))
        assertFalse(shouldShowForegroundSyncIndicator(true, isOffline = true, isManualReconnecting = false, reconnectErrorMessage = null))
        assertFalse(shouldShowForegroundSyncIndicator(true, isOffline = false, isManualReconnecting = true, reconnectErrorMessage = null))
        assertFalse(shouldShowForegroundSyncIndicator(true, isOffline = false, isManualReconnecting = false, reconnectErrorMessage = "failed"))
    }

    @Test
    fun `cancelInFlightTranscriptCalls aborts transcript fetch without cancelling sibling listAgents`(): Unit = runBlocking {
        val server = MockWebServer()
        val bothEntered = CountDownLatch(2)
        val releaseListAgents = CountDownLatch(1)
        val releaseTranscript = CountDownLatch(1)

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    path.contains("/api/listAgents") -> {
                        bothEntered.countDown()
                        releaseListAgents.await(5, TimeUnit.SECONDS)
                        jsonOk("""{"agents":[]}""")
                    }
                    path.contains("/api/getAgentTranscriptWindow") -> {
                        bothEntered.countDown()
                        releaseTranscript.await(5, TimeUnit.SECONDS)
                        jsonOk("""{"entries":[]}""")
                    }
                    else -> jsonOk("{}")
                }
            }
        }
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            seedPairedCredentials(baseUrl, "tok-776-cancel")
            val api = HostApiService(
                context,
                OkHttpClient(),
                gatewayUrlProvider = { baseUrl },
                tokenProvider = { "tok-776-cancel" }
            )

            val listDeferred = async(Dispatchers.IO) { runCatching { api.listAgents() } }
            val transcriptDeferred = async(Dispatchers.IO) { runCatching { api.getAgentTranscriptWindow("bot-1") } }

            assertTrue("Expected both calls in flight", bothEntered.await(5, TimeUnit.SECONDS))
            api.cancelInFlightTranscriptCalls()
            releaseListAgents.countDown()

            val listResult = listDeferred.await()
            val transcriptResult = transcriptDeferred.await()

            assertTrue("Sibling listAgents should not be cancelled", listResult.isSuccess)
            assertTrue("Transcript call should be aborted", transcriptResult.exceptionOrNull() is IOException)
        } finally {
            releaseListAgents.countDown()
            releaseTranscript.countDown()
            server.shutdown()
        }
    }

    @Test
    fun `prepareTransportForForegroundResume with default cancelInFlight false does not abort concurrent transcript fetch`(): Unit = runBlocking {
        val server = MockWebServer()
        val transcriptEntered = CountDownLatch(1)
        val releaseTranscript = CountDownLatch(1)

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                if (path.contains("/api/getAgentTranscriptWindow")) {
                    transcriptEntered.countDown()
                    releaseTranscript.await(5, TimeUnit.SECONDS)
                    return jsonOk(
                        """{"entries":[{"kind":"message","id":"e2","seq":2,"timestampMs":2000,"role":"assistant","content":"ready"}]}"""
                    )
                }
                return jsonOk("{}")
            }
        }
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            seedPairedCredentials(baseUrl, "tok-776-probe")
            val api = HostApiService(
                context,
                OkHttpClient(),
                gatewayUrlProvider = { baseUrl },
                tokenProvider = { "tok-776-probe" }
            )

            val transcriptDeferred = async(Dispatchers.IO) { api.getAgentTranscriptWindow("bot-1") }
            assertTrue(transcriptEntered.await(5, TimeUnit.SECONDS))

            val resolved = api.prepareTransportForForegroundResume(longBackground = true)
            assertEquals(baseUrl, resolved)

            releaseTranscript.countDown()
            val window = transcriptDeferred.await()
            assertEquals(listOf("e2"), window.entries.map { it.id })
        } finally {
            releaseTranscript.countDown()
            server.shutdown()
        }
    }

    @Test
    fun `performForegroundResumeRefresh refreshes home and active chat concurrently after long background`(): Unit = runBlocking {
        val server = MockWebServer()
        val returnReply = AtomicBoolean(false)
        val listCalls = AtomicInteger(0)
        val transcriptCalls = AtomicInteger(0)

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    path.contains("/api/listAgents") -> {
                        listCalls.incrementAndGet()
                        jsonOk(
                            """{"agents":[{"id":"bot-1","name":"Bot 1","isRunning":false,"lastMessagePreview":"done","newestEntryId":"${if (returnReply.get()) "e2" else "e1"}"}]}"""
                        )
                    }
                    path.contains("/api/openAgentWindowed") || path.contains("/api/getAgentTranscriptWindow") -> {
                        transcriptCalls.incrementAndGet()
                        val entries = if (returnReply.get()) {
                            """
                            [
                              {"kind":"message","id":"e1","seq":1,"timestampMs":1000,"role":"user","content":"hi"},
                              {"kind":"message","id":"e2","seq":2,"timestampMs":2000,"role":"assistant","content":"finished while backgrounded"}
                            ]
                            """.trimIndent()
                        } else {
                            """[{"kind":"message","id":"e1","seq":1,"timestampMs":1000,"role":"user","content":"hi"}]"""
                        }
                        jsonOk("""{"entries":$entries}""")
                    }
                    path.contains("/health") -> jsonOk("""{"ok":true}""")
                    path.contains("/connect/status") -> jsonOk("""{"connected":true}""")
                    path.contains("/api/getHostSettings") -> jsonOk("""{}""")
                    else -> jsonOk("""{}""")
                }
            }
        }
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            seedPairedCredentials(baseUrl, "tok-776-resume")
            val client = OkHttpClient()
            val api = HostApiService(
                context,
                client,
                gatewayUrlProvider = { baseUrl },
                tokenProvider = { "tok-776-resume" }
            )
            val stream = HostEventStream(context, client) { baseUrl }
            val repository = ChatRepository(context, api, stream, db)
            try {
                repository.refreshHostId()
                repository.openChat("bot-1")

                assertEquals(listOf("e1"), repository.chatState.value.entries.map { it.id })

                returnReply.set(true)
                repository.onAppBackground()
                val bgAtField = ChatRepository::class.java.getDeclaredField("backgroundedAtMs").apply { isAccessible = true }
                bgAtField.setLong(repository, System.currentTimeMillis() - 45_000L)
                repository.onAppForeground()

                val beforeListCalls = listCalls.get()
                val beforeTranscriptCalls = transcriptCalls.get()
                repository.performForegroundResumeRefresh()

                assertTrue("Expected refreshHomeFromHost to complete", listCalls.get() > beforeListCalls)
                assertTrue("Expected refreshActiveChat to complete", transcriptCalls.get() > beforeTranscriptCalls)
                assertEquals(listOf("e1", "e2"), repository.chatState.value.entries.map { it.id })
                assertFalse(repository.homeState.value.isForegroundReconnecting)
            } finally {
                repository.closeAndAwait()
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `performForegroundResumeRefresh runs fast 500ms retries past offline grace window and clears syncing state`(): Unit = runBlocking {
        val server = MockWebServer()
        val windowAttempts = AtomicInteger(0)
        val failWindow = AtomicBoolean(true)

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    path.contains("/api/openAgentWindowed") && windowAttempts.get() == 0 -> {
                        jsonOk("""{"entries":[{"kind":"message","id":"e1","seq":1,"timestampMs":1000,"role":"user","content":"hi"}]}""")
                    }
                    path.contains("/api/getAgentTranscriptWindow") -> {
                        val n = windowAttempts.incrementAndGet()
                        if (failWindow.get() && n <= 2) {
                            MockResponse().setResponseCode(500).setBody("""{"error":"transient"}""")
                        } else {
                            jsonOk(
                                """
                                {
                                  "entries":[
                                    {"kind":"message","id":"e1","seq":1,"timestampMs":1000,"role":"user","content":"hi"},
                                    {"kind":"message","id":"e2","seq":2,"timestampMs":2000,"role":"assistant","content":"recovered fast"}
                                  ]
                                }
                                """.trimIndent()
                            )
                        }
                    }
                    path.contains("/api/listAgents") -> jsonOk("""{"agents":[{"id":"bot-1","name":"Bot 1"}]}""")
                    path.contains("/health") -> jsonOk("""{"ok":true}""")
                    path.contains("/connect/status") -> jsonOk("""{"connected":true}""")
                    path.contains("/api/getHostSettings") -> jsonOk("""{}""")
                    else -> jsonOk("""{}""")
                }
            }
        }
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            seedPairedCredentials(baseUrl, "tok-776-retry")
            val client = OkHttpClient()
            val api = HostApiService(
                context,
                client,
                gatewayUrlProvider = { baseUrl },
                tokenProvider = { "tok-776-retry" }
            )
            val stream = HostEventStream(context, client) { baseUrl }
            val repository = ChatRepository(context, api, stream, db)
            try {
                repository.refreshHostId()
                repository.openChat("bot-1")

                // Simulate resume happening after FOREGROUND_OFFLINE_GRACE_MS has already elapsed.
                val lastResumeField = ChatRepository::class.java.getDeclaredField("lastForegroundResumeAtMs").apply { isAccessible = true }
                lastResumeField.setLong(repository, System.currentTimeMillis() - FOREGROUND_OFFLINE_GRACE_MS - 5_000L)

                repository.performForegroundResumeRefresh()

                val deadline = System.currentTimeMillis() + 5_000L
                while (System.currentTimeMillis() < deadline &&
                    repository.chatState.value.entries.map { it.id } != listOf("e1", "e2")
                ) {
                    delay(40L)
                }

                assertEquals(listOf("e1", "e2"), repository.chatState.value.entries.map { it.id })
                assertTrue("Expected at least 3 transcript attempts (initial + fast 500ms retries)", windowAttempts.get() >= 3)

                val stateDeadline = System.currentTimeMillis() + 2_000L
                while (System.currentTimeMillis() < stateDeadline && repository.homeState.value.isForegroundReconnecting) {
                    delay(25L)
                }
                assertFalse(repository.homeState.value.isForegroundReconnecting)
            } finally {
                repository.closeAndAwait()
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `completion push prefetches transcript read-only while backgrounded`(): Unit = runBlocking {
        val server = MockWebServer()
        val openCalls = AtomicInteger(0)
        val readOnlyCalls = AtomicInteger(0)
        val lastMethod = AtomicReference<String?>(null)

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                return when {
                    path.contains("/api/openAgentWindowed") -> {
                        openCalls.incrementAndGet()
                        lastMethod.set("openAgentWindowed")
                        jsonOk("""{"entries":[{"kind":"message","id":"e1","seq":1,"timestampMs":1000,"role":"user","content":"hi"}]}""")
                    }
                    path.contains("/api/getAgentTranscriptWindow") -> {
                        readOnlyCalls.incrementAndGet()
                        lastMethod.set("getAgentTranscriptWindow")
                        jsonOk(
                            """
                            {
                              "entries":[
                                {"kind":"message","id":"e1","seq":1,"timestampMs":1000,"role":"user","content":"hi"},
                                {"kind":"message","id":"e2","seq":2,"timestampMs":2000,"role":"assistant","content":"prefetched from push"}
                              ]
                            }
                            """.trimIndent()
                        )
                    }
                    else -> jsonOk("""{}""")
                }
            }
        }
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            seedPairedCredentials(baseUrl, "tok-776-push")
            val client = OkHttpClient()
            val api = HostApiService(
                context,
                client,
                gatewayUrlProvider = { baseUrl },
                tokenProvider = { "tok-776-push" }
            )
            val stream = HostEventStream(context, client) { baseUrl }
            val repository = ChatRepository(context, api, stream, db)
            try {
                repository.refreshHostId()
                repository.openChat("bot-1")
                val openCallsBeforePush = openCalls.get()

                AppContextHolder.setAgentCompletionPushListener { agentId ->
                    repository.onCompletionPushReceived(agentId)
                }
                setAppForegroundCount(0)
                repository.onAppBackground()

                val pushPayload = JSONObject()
                    .put("id", "notif-776-1")
                    .put("type", "reply")
                    .put("kind", "agent-done")
                    .put("agentId", "bot-1")
                    .put("title", "Bot 1")
                    .put("body", "prefetched from push")
                NotificationService.deliverIncoming(context, "dev-776", pushPayload, "notif-776-1", false)

                val deadline = System.currentTimeMillis() + 5_000L
                while (System.currentTimeMillis() < deadline &&
                    repository.chatState.value.entries.map { it.id } != listOf("e1", "e2")
                ) {
                    delay(30L)
                }

                assertEquals(listOf("e1", "e2"), repository.chatState.value.entries.map { it.id })
                assertTrue("Expected read-only getAgentTranscriptWindow prefetch", readOnlyCalls.get() >= 1)
                assertEquals("Push prefetch must not call openAgentWindowed", openCallsBeforePush, openCalls.get())
            } finally {
                repository.closeAndAwait()
            }
        } finally {
            server.shutdown()
        }
    }
}
