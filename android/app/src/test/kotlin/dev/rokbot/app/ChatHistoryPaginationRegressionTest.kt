package dev.rokbot.app

import android.content.Context
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.mergeRefreshedTranscriptWindow
import dev.rokbot.nativeapp.AppContextHolder
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.atomic.AtomicBoolean

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ChatHistoryPaginationRegressionTest {

    private lateinit var context: Context
    private lateinit var db: LocalCacheDb

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("rokbot_native", Context.MODE_PRIVATE).edit().clear().commit()
        resetCachedToken()
        setAppForegroundCount(1)
        db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
    }

    @After
    fun tearDown() {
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
            .putString("deviceId", "dev-pag-test")
            .commit()
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, fakeCipher)
        plainField.set(null, token)
    }

    private fun entry(id: String, seq: Long, ts: Long = seq * 1000L, role: String = "assistant") = TranscriptEntry(
        kind = "message",
        id = id,
        seq = seq,
        timestampMs = ts,
        role = role,
        content = "msg $id"
    )

    private fun entryJson(seq: Long, kind: String = "message"): JSONObject = JSONObject().apply {
        put("id", "m-$seq")
        put("seq", seq)
        put("kind", kind)
        put("timestampMs", 1_700_000_000_000L + seq * 1000L)
        if (kind == "message") {
            put("role", if (seq % 2L == 1L) "user" else "assistant")
            put("content", "synthetic message $seq")
        } else if (kind == "tool-call") {
            put("toolCallId", "tc-$seq")
            put("name", "box_exec")
            put("status", "done")
        }
    }

    @Test
    fun `cache restore with shifted fresh window must NOT overwrite nextBeforeSeq to null`() {
        val cached = (50L..130L).map { entry("m-$it", it) }
        val fresh = (53L..132L).map { entry("m-$it", it) }
        val (merged, nextBefore) = mergeRefreshedTranscriptWindow(
            existingEntries = cached,
            freshWindowEntries = fresh,
            existingNextBeforeSeq = null,
            freshNextBeforeSeq = 53L,
            existingCursorAuthoritative = false
        )
        assertEquals((50L..132L).map { "m-$it" }, merged.map { it.id })
        assertEquals(53L, nextBefore)
    }

    @Test
    fun `multi-page continuous pagination reaches seq 1, survives transient failure + retry, and keeps paged history on foreground refresh`() = runBlocking {
        val server = MockWebServer()
        val failNextOlder = AtomicBoolean(false)
        val newReplyArrived = AtomicBoolean(false)
        val requestedBeforeSeqs = CopyOnWriteArrayList<Long?>()

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                val bodyStr = request.body.readUtf8()
                val args = runCatching { JSONObject(bodyStr) }.getOrNull() ?: JSONObject()
                return when {
                    path.contains("/api/openAgentWindowed") || path.contains("/api/getAgentTranscriptWindow") -> {
                        val beforeSeq = if (args.has("beforeSeq") && !args.isNull("beforeSeq")) args.getLong("beforeSeq") else null
                        requestedBeforeSeqs.add(beforeSeq)
                        if (beforeSeq != null && failNextOlder.compareAndSet(true, false)) {
                            MockResponse().setResponseCode(503).setBody("""{"error":"transient upstream timeout"}""")
                        } else {
                            val totalMax = if (newReplyArrived.get()) 262L else 260L
                            val endSeq = (beforeSeq?.minus(1L)) ?: totalMax
                            val startSeq = (endSeq - 79L).coerceAtLeast(1L)
                            val arr = JSONArray()
                            if (startSeq <= endSeq) {
                                for (s in startSeq..endSeq) {
                                    arr.put(entryJson(s))
                                }
                            }
                            val nextBefore = if (startSeq > 1L) startSeq else JSONObject.NULL
                            MockResponse()
                                .setResponseCode(200)
                                .addHeader("Content-Type", "application/json")
                                .setBody(JSONObject().apply {
                                    put("entries", arr)
                                    put("nextBeforeSeq", nextBefore)
                                }.toString())
                        }
                    }
                    path.contains("/api/listAgents") -> MockResponse().setResponseCode(200).setBody("""{"agents":[{"id":"bot-1","name":"Bot 1"}]}""")
                    else -> MockResponse().setResponseCode(200).setBody("{}")
                }
            }
        }
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            seedPairedCredentials(baseUrl, "tok-pag")
            val okHttp = OkHttpClient()
            val api = HostApiService(context, okHttp, gatewayUrlProvider = { baseUrl }, tokenProvider = { "tok-pag" })
            val eventStream = HostEventStream(context, okHttp) { baseUrl }
            val repo = ChatRepository(context, api, eventStream, db)
            val hostId = repo.refreshHostId()

            // Seed Room cache with slightly older tail (178..257) while server is at 181..260 (nextBeforeSeq = 181)
            val staleCache = (178L..257L).map { entry("m-$it", it) }
            db.transcriptCacheDao().upsertTranscript(
                dev.rokbot.app.data.local.CachedTranscriptEntity(
                    cacheKey = dev.rokbot.app.data.local.HostKeyHelper.scopedKey(hostId, "bot-1"),
                    hostId = hostId,
                    agentId = "bot-1",
                    entriesJson = kotlinx.serialization.json.Json.encodeToString(
                        kotlinx.serialization.builtins.ListSerializer(TranscriptEntry.serializer()),
                        staleCache
                    ),
                    updatedAt = System.currentTimeMillis()
                )
            )

            repo.openChat("bot-1")
            val afterOpen = repo.chatState.value
            assertEquals("nextBeforeSeq must NOT be wiped by stale cache overlap", 181L, afterOpen.nextBeforeSeq)

            // Page 2: transient network failure -> must preserve cursor 181 and expose error
            failNextOlder.set(true)
            val failedOk = repo.loadOlderMessages()
            assertTrue("Expected failure result on 503", !failedOk)
            assertEquals(181L, repo.chatState.value.nextBeforeSeq)
            assertNotNull("Expected olderLoadError to be surfaced", repo.chatState.value.olderLoadError)

            // Retry same cursor 181 -> succeeds
            val retryOk = repo.loadOlderMessages()
            assertTrue(retryOk)
            assertNull(repo.chatState.value.olderLoadError)
            assertEquals(101L, repo.chatState.value.nextBeforeSeq)

            // Foreground refresh with new messages (261, 262) must preserve paged history (101..260) and cursor 101
            newReplyArrived.set(true)
            repo.performForegroundResumeRefresh()
            assertEquals(101L, repo.chatState.value.nextBeforeSeq)
            assertTrue(repo.chatState.value.entries.any { it.id == "m-262" })
            assertTrue(repo.chatState.value.entries.any { it.id == "m-101" })

            // Page 3 & 4 down to seq 1
            assertTrue(repo.loadOlderMessages())
            assertEquals(21L, repo.chatState.value.nextBeforeSeq)
            assertTrue(repo.loadOlderMessages())
            assertNull(repo.chatState.value.nextBeforeSeq)
            assertEquals((1L..262L).map { "m-$it" }, repo.chatState.value.entries.map { it.id })
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `loadOlderMessages skips hidden-only page, guards non-advancing cursor, and blocks cross-agent bleed`() = runBlocking {
        val server = MockWebServer()
        val pageDelayGate = java.util.concurrent.CountDownLatch(1)
        val inFlightReached = java.util.concurrent.CountDownLatch(1)

        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                val bodyStr = request.body.readUtf8()
                val args = runCatching { JSONObject(bodyStr) }.getOrNull() ?: JSONObject()
                val agentId = args.optString("id", "")
                val beforeSeq = if (args.has("beforeSeq") && !args.isNull("beforeSeq")) args.getLong("beforeSeq") else null
                if (!path.contains("/api/openAgentWindowed") && !path.contains("/api/getAgentTranscriptWindow")) {
                    return MockResponse().setResponseCode(200).setBody("{}")
                }

                if (agentId == "bot-hidden") {
                    return when (beforeSeq) {
                        null -> MockResponse().setResponseCode(200).setBody(JSONObject().apply {
                            put("entries", JSONArray().apply {
                                for (s in 101L..120L) put(entryJson(s))
                            })
                            put("nextBeforeSeq", 101L)
                        }.toString())
                        101L -> MockResponse().setResponseCode(200).setBody(JSONObject().apply {
                            put("entries", JSONArray().apply {
                                for (s in 61L..100L) put(entryJson(s, kind = "tool-call"))
                            })
                            put("nextBeforeSeq", 61L)
                        }.toString())
                        61L -> MockResponse().setResponseCode(200).setBody(JSONObject().apply {
                            put("entries", JSONArray().apply {
                                for (s in 1L..20L) put(entryJson(s))
                            })
                            // Intentionally non-advancing (>= 61) should be rejected to prevent infinite loop
                            put("nextBeforeSeq", 61L)
                        }.toString())
                        else -> MockResponse().setResponseCode(200).setBody("""{"entries":[]}""")
                    }
                }

                if (agentId == "bot-a") {
                    return if (beforeSeq == null) {
                        MockResponse().setResponseCode(200).setBody(JSONObject().apply {
                            put("entries", JSONArray().apply { put(entryJson(50L)) })
                            put("nextBeforeSeq", 50L)
                        }.toString())
                    } else {
                        inFlightReached.countDown()
                        pageDelayGate.await(5, java.util.concurrent.TimeUnit.SECONDS)
                        MockResponse().setResponseCode(200).setBody(JSONObject().apply {
                            put("entries", JSONArray().apply { put(entryJson(10L)) })
                            put("nextBeforeSeq", JSONObject.NULL)
                        }.toString())
                    }
                }

                if (agentId == "bot-b") {
                    return MockResponse().setResponseCode(200).setBody(JSONObject().apply {
                        put("entries", JSONArray().apply { put(entryJson(200L)) })
                        put("nextBeforeSeq", JSONObject.NULL)
                    }.toString())
                }

                return MockResponse().setResponseCode(200).setBody("""{"entries":[]}""")
            }
        }
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            seedPairedCredentials(baseUrl, "tok-pag-2")
            val okHttp = OkHttpClient()
            val api = HostApiService(context, okHttp, gatewayUrlProvider = { baseUrl }, tokenProvider = { "tok-pag-2" })
            val eventStream = HostEventStream(context, okHttp) { baseUrl }
            val repo = ChatRepository(context, api, eventStream, db)
            repo.refreshHostId()

            // 1. Hidden-only page hop + non-advancing cursor guard
            repo.openChat("bot-hidden")
            assertEquals(101L, repo.chatState.value.nextBeforeSeq)
            assertTrue(repo.loadOlderMessages())
            assertNull("Non-advancing cursor must stop pagination cleanly", repo.chatState.value.nextBeforeSeq)
            assertTrue(repo.chatState.value.entries.any { it.id == "m-1" })
            assertTrue(repo.chatState.value.entries.any { it.id == "m-120" })

            // 2. Cross-agent isolation: switching from bot-a to bot-b mid-load must NOT bleed bot-a entries
            repo.openChat("bot-a")
            assertEquals(50L, repo.chatState.value.nextBeforeSeq)
            val loadJob = async(kotlinx.coroutines.Dispatchers.IO) { repo.loadOlderMessages() }
            assertTrue(inFlightReached.await(5, java.util.concurrent.TimeUnit.SECONDS))
            repo.openChat("bot-b")
            pageDelayGate.countDown()
            loadJob.await()

            assertEquals("bot-b", repo.chatState.value.agentId)
            assertEquals(listOf("m-200"), repo.chatState.value.entries.map { it.id })
        } finally {
            pageDelayGate.countDown()
            server.shutdown()
        }
    }

    @Test
    fun `stepOlderPaginationTrigger avoids infinite retry loops and allows retry after error clears`() {
        // Normal top reach triggers load
        val s1 = dev.rokbot.app.ui.chat.stepOlderPaginationTrigger(
            nearTop = true,
            beforeSeq = 181L,
            isLoadingOlder = false,
            olderLoadError = null,
            lastAttemptedBeforeSeq = null
        )
        assertTrue(s1.shouldTriggerLoad)
        assertEquals(181L, s1.nextLastAttemptedBeforeSeq)

        // When failure occurs on 181L, staying near top does NOT loop
        val s2 = dev.rokbot.app.ui.chat.stepOlderPaginationTrigger(
            nearTop = true,
            beforeSeq = 181L,
            isLoadingOlder = false,
            olderLoadError = "timeout",
            lastAttemptedBeforeSeq = s1.nextLastAttemptedBeforeSeq
        )
        assertTrue(!s2.shouldTriggerLoad)
        assertTrue(!s2.shouldClearError)

        // Scrolling away from top resets lastAttemptedBeforeSeq and requests error clear
        val s3 = dev.rokbot.app.ui.chat.stepOlderPaginationTrigger(
            nearTop = false,
            beforeSeq = 181L,
            isLoadingOlder = false,
            olderLoadError = "timeout",
            lastAttemptedBeforeSeq = s2.nextLastAttemptedBeforeSeq
        )
        assertTrue(!s3.shouldTriggerLoad)
        assertNull(s3.nextLastAttemptedBeforeSeq)
        assertTrue(s3.shouldClearError)

        // Scrolling back to top after error cleared triggers retry on same cursor 181L
        val s4 = dev.rokbot.app.ui.chat.stepOlderPaginationTrigger(
            nearTop = true,
            beforeSeq = 181L,
            isLoadingOlder = false,
            olderLoadError = null,
            lastAttemptedBeforeSeq = s3.nextLastAttemptedBeforeSeq
        )
        assertTrue(s4.shouldTriggerLoad)
        assertEquals(181L, s4.nextLastAttemptedBeforeSeq)
    }
}
