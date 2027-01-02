package dev.rokbot.app.data.repo

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.RokBotApp
import dev.rokbot.app.data.local.HostKeyHelper
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.local.OutboxItemEntity
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.Collections
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave46OutboxConcurrencyTest {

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
            .putString("deviceId", "dev-wave46")
            .commit()
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, fakeCipher)
        plainField.set(null, token)
    }

    private fun currentHostId(): String = HostKeyHelper.hostId(
        Storage.getGatewayUrl(context),
        Storage.getDeviceId(context),
        Storage.getAccountUserId(context) ?: Storage.getAccountUsername(context)
    )

    @Test
    fun `sendMessage completes in repository scope when caller UI scope cancels mid-send`(): Unit = runBlocking {
        val server = MockWebServer()
        val sendEntered = CountDownLatch(1)
        val allowSendReturn = CountDownLatch(1)
        val sendCalls = AtomicInteger(0)

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                if (path.contains("/api/sendPrompt") || path.contains("/local/chat/send") || path.contains("sendPrompt")) {
                    sendCalls.incrementAndGet()
                    sendEntered.countDown()
                    allowSendReturn.await(5, TimeUnit.SECONDS)
                    return MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody(
                            """
                            {
                              "accepted": true,
                              "entries": [
                                {"kind":"message","id":"srv-m1","seq":1,"timestampMs":1700000000000,"role":"user","content":"persist me"}
                              ]
                            }
                            """.trimIndent()
                        )
                }
                return MockResponse().setResponseCode(200).setBody("{}")
            }
        }
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            seedPairedCredentials(baseUrl, "tok-wave46-send")
            val client = OkHttpClient()
            val api = HostApiService(
                context,
                client,
                gatewayUrlProvider = { baseUrl },
                tokenProvider = { "tok-wave46-send" }
            )
            val stream = HostEventStream(context, client) { null }
            val repository = ChatRepository(context, api, stream, db)
            try {
                val hostId = repository.refreshHostId()

                val uiScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
                val uiJob = uiScope.launch {
                    repository.sendMessage("bot-1", "persist me", emptyList())
                }

                assertTrue("Expected sendPrompt request to reach server", sendEntered.await(5, TimeUnit.SECONDS))
                uiScope.cancel()
                uiJob.join()

                allowSendReturn.countDown()
                val deadline = System.currentTimeMillis() + 5_000L
                while (System.currentTimeMillis() < deadline &&
                    (db.outboxDao().getOutbox(hostId).isNotEmpty() || repository.inFlightSendNonces.isNotEmpty())
                ) {
                    delay(25L)
                }

                assertEquals(1, sendCalls.get())
                assertTrue("Expected outbox item to be deleted after repository-scoped send", db.outboxDao().getOutbox(hostId).isEmpty())
                assertTrue(repository.inFlightSendNonces.isEmpty())
            } finally {
                allowSendReturn.countDown()
                repository.closeAndAwait()
            }
        } finally {
            allowSendReturn.countDown()
            server.shutdown()
        }
    }

    @Test
    fun `processOutboxItem rethrows CancellationException without recording a failed send attempt`(): Unit = runBlocking {
        val server = MockWebServer()
        val statusEntered = CountDownLatch(1)
        val releaseServer = CountDownLatch(1)

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                statusEntered.countDown()
                releaseServer.await(5, TimeUnit.SECONDS)
                return MockResponse().setResponseCode(200).setBody("""{"accepted":false,"entries":[]}""")
            }
        }
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            seedPairedCredentials(baseUrl, "tok-wave46-cancel")
            val client = OkHttpClient()
            val api = HostApiService(
                context,
                client,
                gatewayUrlProvider = { baseUrl },
                tokenProvider = { "tok-wave46-cancel" }
            )
            val stream = HostEventStream(context, client) { null }
            val repository = ChatRepository(context, api, stream, db)
            try {
                val hostId = repository.refreshHostId()

                val item = OutboxItemEntity(
                    id = "ob-cancel-1",
                    hostId = hostId,
                    agentId = "bot-1",
                    clientNonce = "nonce-cancel-1",
                    prompt = "hello",
                    attachmentPathsJson = "[]",
                    attachmentNamesJson = "[]",
                    pendingUploadsJson = "[]",
                    attempts = 0,
                    nextAttemptAt = 0L,
                    lastError = null,
                    permanentFailure = false,
                    createdAt = 1_000L
                )
                db.outboxDao().upsertItem(item)

                val thrown = CompletableDeferred<Throwable?>()
                val job = launch(Dispatchers.IO) {
                    try {
                        repository.processOutboxItem(item)
                        thrown.complete(null)
                    } catch (t: Throwable) {
                        thrown.complete(t)
                    }
                }

                assertTrue("Expected promptAcceptanceStatus call", statusEntered.await(5, TimeUnit.SECONDS))
                job.cancel()
                releaseServer.countDown()
                job.join()

                val err = thrown.await()
                assertTrue("Expected CancellationException to be rethrown, got $err", err is CancellationException)

                val persisted = db.outboxDao().getOutbox(hostId).single()
                assertEquals(0, persisted.attempts)
                assertNull(persisted.lastError)
                assertFalse(persisted.permanentFailure)
                assertFalse(repository.inFlightSendNonces.contains("nonce-cancel-1"))
            } finally {
                releaseServer.countDown()
                repository.closeAndAwait()
            }
        } finally {
            releaseServer.countDown()
            server.shutdown()
        }
    }

    @Test
    fun `scheduleTextLaneSweep skips inFlightSendNonces and reschedule does not cancel in-flight processOutboxItem`(): Unit = runBlocking {
        val server = MockWebServer()
        val seenBodies = Collections.synchronizedList(mutableListOf<String>())
        val sendEntered = CountDownLatch(1)
        val allowSendFinish = CountDownLatch(1)
        val sendCount = AtomicInteger(0)

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                val body = request.body.readUtf8()
                seenBodies.add("$path:$body")
                if (path.contains("promptAcceptanceStatus") || path.contains("promptStatus") || body.contains("promptAcceptanceStatus")) {
                    return MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody("""{"accepted":false,"entries":[]}""")
                }
                if (path.contains("sendPrompt") || body.contains("sendPrompt")) {
                    sendCount.incrementAndGet()
                    sendEntered.countDown()
                    allowSendFinish.await(5, TimeUnit.SECONDS)
                    return MockResponse()
                        .setResponseCode(200)
                        .addHeader("Content-Type", "application/json")
                        .setBody(
                            """
                            {
                              "accepted": true,
                              "entries": [
                                {"kind":"message","id":"srv-sweep-1","seq":2,"timestampMs":1700000001000,"role":"user","content":"sweep-ready","clientNonce":"nonce-sweep"}
                              ]
                            }
                            """.trimIndent()
                        )
                }
                return MockResponse().setResponseCode(200).setBody("{}")
            }
        }
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            seedPairedCredentials(baseUrl, "tok-wave46-sweep")
            val client = OkHttpClient()
            val api = HostApiService(
                context,
                client,
                gatewayUrlProvider = { baseUrl },
                tokenProvider = { "tok-wave46-sweep" }
            )
            val stream = HostEventStream(context, client) { null }
            val repository = ChatRepository(context, api, stream, db)
            try {
                val hostId = repository.refreshHostId()

                val inFlightItem = OutboxItemEntity(
                    id = "ob-inflight",
                    hostId = hostId,
                    agentId = "bot-inflight",
                    clientNonce = "nonce-inflight",
                    prompt = "already sending",
                    attachmentPathsJson = "[]",
                    attachmentNamesJson = "[]",
                    pendingUploadsJson = "[]",
                    attempts = 0,
                    nextAttemptAt = 0L,
                    lastError = null,
                    permanentFailure = false,
                    createdAt = 1_000L
                )
                val sweepItem = OutboxItemEntity(
                    id = "ob-sweep",
                    hostId = hostId,
                    agentId = "bot-sweep",
                    clientNonce = "nonce-sweep",
                    prompt = "sweep-ready",
                    attachmentPathsJson = "[]",
                    attachmentNamesJson = "[]",
                    pendingUploadsJson = "[]",
                    attempts = 0,
                    nextAttemptAt = 0L,
                    lastError = null,
                    permanentFailure = false,
                    createdAt = 1_001L
                )
                db.outboxDao().upsertItem(inFlightItem)
                db.outboxDao().upsertItem(sweepItem)
                repository.inFlightSendNonces.add("nonce-inflight")

                repository.scheduleTextLaneSweep(delayMs = 0L, ignoreBackoff = true)
                assertTrue(
                    "Expected sweep item sendPrompt to start; seen=$seenBodies outbox=${db.outboxDao().getOutbox(hostId)}",
                    sendEntered.await(5, TimeUnit.SECONDS)
                )

                // Reschedule while processOutboxItem("nonce-sweep") is actively in-flight; must NOT cancel it.
                repository.scheduleTextLaneSweep(delayMs = 10L, ignoreBackoff = true)
                delay(50L)
                allowSendFinish.countDown()

                val deadline = System.currentTimeMillis() + 5_000L
                while (System.currentTimeMillis() < deadline &&
                    db.outboxDao().getOutbox(hostId).any { it.id == "ob-sweep" }
                ) {
                    delay(25L)
                }

                val remaining = db.outboxDao().getOutbox(hostId)
                assertEquals("Only the skipped inFlight item should remain", listOf("ob-inflight"), remaining.map { it.id })
                assertEquals("Expected nonce-sweep to be sent once without duplicate or retry", 1, sendCount.get())
                assertTrue("inFlight nonce must never be sent by sweep", seenBodies.none { it.contains("nonce-inflight") })
                repository.inFlightSendNonces.remove("nonce-inflight")
            } finally {
                allowSendFinish.countDown()
                repository.closeAndAwait()
            }
        } finally {
            allowSendFinish.countDown()
            server.shutdown()
        }
    }
}
