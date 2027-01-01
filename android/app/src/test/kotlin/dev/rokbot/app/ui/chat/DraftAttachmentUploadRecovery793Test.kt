package dev.rokbot.app.ui.chat

import android.content.Context
import android.net.Uri
import android.os.Looper
import androidx.compose.runtime.mutableStateListOf
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.RokBotApp
import dev.rokbot.app.data.local.DraftAttachment
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertEquals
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
import java.io.ByteArrayInputStream
import java.io.File
import java.net.SocketTimeoutException
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class DraftAttachmentUploadRecovery793Test {

    private lateinit var context: Context

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
    }

    @After
    fun tearDown() {
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        Storage.clearCredentials(context)
    }

    @Test
    fun `restoreDraftAttachments restarts uncommitted items and marks blank URI as retryable error`() {
        val attachments = mutableStateListOf<ComposerAttachmentItem>()
        val draft = listOf(
            DraftAttachment(
                localUri = "content://media/external/images/18761",
                name = "18761.jpg",
                size = 440_000L,
                mimeType = "image/jpeg",
                committedPath = null,
                uploadId = "upload-uncommitted-1"
            ),
            DraftAttachment(
                localUri = "content://media/external/images/done",
                name = "done.png",
                size = 12_345L,
                mimeType = "image/png",
                committedPath = "/uploads/done.png",
                uploadId = "upload-committed-2"
            ),
            DraftAttachment(
                localUri = "",
                name = "missing.jpg",
                size = 500L,
                mimeType = "image/jpeg",
                committedPath = null,
                uploadId = "upload-missing-3"
            )
        )

        val result = restoreDraftAttachments(
            decodedAttachments = draft,
            composerAttachments = attachments,
            unavailableErrorText = "Attachment unavailable"
        )

        assertEquals(3, attachments.size)
        // Uncommitted valid URI is queued for upload restart, not left permanently idle
        assertEquals(listOf("upload-uncommitted-1" to "content://media/external/images/18761"), result.itemsToRestart)
        assertNull(attachments[0].committedPath)
        assertNull(attachments[0].error)
        assertEquals(0f, attachments[0].progress, 0.001f)

        // Already committed attachment stays committed at progress 1f
        assertEquals("/uploads/done.png", attachments[1].committedPath)
        assertEquals(1f, attachments[1].progress, 0.001f)
        assertNull(attachments[1].error)

        // Uncommitted item with blank URI is marked with error so it never spins forever
        assertNull(attachments[2].committedPath)
        assertEquals("Attachment unavailable", attachments[2].error)

        // Re-running restore does not duplicate existing items
        val second = restoreDraftAttachments(
            decodedAttachments = draft,
            composerAttachments = attachments,
            unavailableErrorText = "Attachment unavailable"
        )
        assertEquals(3, attachments.size)
        assertTrue(second.itemsToRestart.isEmpty())
    }

    @Test
    fun `findStalledAttachmentUploads recovers orphaned in-flight uploads on resume`() {
        val attachments = mutableStateListOf(
            ComposerAttachmentItem(
                id = "stalled-1",
                localUri = "content://media/1",
                name = "1.jpg",
                committedPath = null,
                error = null
            ),
            ComposerAttachmentItem(
                id = "active-2",
                localUri = "content://media/2",
                name = "2.jpg",
                committedPath = null,
                error = null
            ),
            ComposerAttachmentItem(
                id = "errored-3",
                localUri = "content://media/3",
                name = "3.jpg",
                committedPath = null,
                error = "network error"
            ),
            ComposerAttachmentItem(
                id = "blank-4",
                localUri = "",
                name = "4.jpg",
                committedPath = null,
                error = null
            )
        )

        val toRestart = findStalledAttachmentUploads(
            composerAttachments = attachments,
            activeJobIds = setOf("active-2"),
            unavailableErrorText = "Attachment unavailable"
        )

        assertEquals(listOf("stalled-1" to "content://media/1"), toRestart)
        assertEquals("Attachment unavailable", attachments[3].error)
        assertNull(attachments[1].error)
    }

    @Test
    fun `single-chunk upload reports monotonic write progress before HTTP 200 and executes onProgress dispatch on Main`() = runBlocking {
        val payloadSize = 440 * 1024 // 440 KB (< 2 MiB chunkSize -> single chunk)
        val payload = ByteArray(payloadSize) { idx -> (idx and 0xFF).toByte() }
        val progressSamples = Collections.synchronizedList(mutableListOf<Float>())
        val callbackThreads = Collections.synchronizedList(mutableListOf<String>())
        val mainUpdateThreads = Collections.synchronizedList(mutableListOf<Boolean>())
        val attachments = mutableStateListOf(
            ComposerAttachmentItem(
                id = "single-440k",
                localUri = "file:///tmp/18761.jpg",
                name = "18761.jpg",
                size = payloadSize.toLong()
            )
        )

        val server = MockWebServer()
        val seenUploadIds = Collections.synchronizedList(mutableListOf<String>())
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val url = request.requestUrl ?: return MockResponse().setResponseCode(404)
                if (url.encodedPath == "/local/attachments/upload") {
                    seenUploadIds.add(url.queryParameter("uploadId").orEmpty())
                    request.body.readByteArray()
                    return MockResponse()
                        .setResponseCode(200)
                        .addHeader("X-RokBot-Upload-Idempotent", "1")
                        .setBody("""{"committedPath":"/uploads/18761.jpg"}""")
                }
                return MockResponse().setResponseCode(404)
            }
        }
        server.start()
        val mainScope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
        val doneLatch = CountDownLatch(1)
        try {
            val base = server.url("/").toString().trimEnd('/')
            val api = HostApiService(
                context = context,
                okHttpClient = OkHttpClient(),
                gatewayUrlProvider = { base },
                tokenProvider = { "tok-793-1234567890" }
            )

            val committed = api.uploadAttachmentChunked(
                agentId = "main",
                filename = "18761.jpg",
                totalSize = payloadSize.toLong(),
                streamProvider = { ByteArrayInputStream(payload) },
                uploadId = "single-440k",
                onProgress = { prog ->
                    callbackThreads.add(Thread.currentThread().name)
                    progressSamples.add(prog)
                    mainScope.launch(Dispatchers.Main.immediate) {
                        mainUpdateThreads.add(Looper.myLooper() == Looper.getMainLooper())
                        updateAttachmentUploadProgress(attachments, "single-440k", prog)
                        if (prog >= 1f) {
                            doneLatch.countDown()
                        }
                    }
                }
            )

            assertEquals("/uploads/18761.jpg", committed)
            assertEquals(listOf("single-440k"), seenUploadIds)
            // Single-chunk 440KB upload must report multiple write-stream progress updates before 1.0f
            assertTrue("Expected write-stream progress samples before 1f, got: $progressSamples", progressSamples.size >= 3)
            assertTrue("Expected intermediate sample in (0f, 0.9f), got: $progressSamples", progressSamples.any { it > 0f && it < 0.9f })
            assertEquals(1f, progressSamples.last(), 0.001f)
            for (i in 1 until progressSamples.size) {
                assertTrue("Progress must be monotonic: $progressSamples", progressSamples[i] >= progressSamples[i - 1])
            }

            // Drain Robolectric main looper so queued Main.immediate updates run and are verified on Main thread
            val deadline = System.currentTimeMillis() + 3_000L
            while (doneLatch.count > 0 && System.currentTimeMillis() < deadline) {
                Shadows.shadowOf(Looper.getMainLooper()).idle()
                Thread.sleep(10)
            }
            Shadows.shadowOf(Looper.getMainLooper()).idle()

            assertTrue("Expected Main thread state updates", mainUpdateThreads.isNotEmpty())
            assertTrue("All Compose state updates must run on Main looper", mainUpdateThreads.all { it })
            assertEquals(1f, attachments[0].progress, 0.001f)

            // Guard check: updateAttachmentUploadProgress does not regress or mutate committed/errored items
            attachments[0] = attachments[0].copy(committedPath = "/uploads/18761.jpg", progress = 1f)
            updateAttachmentUploadProgress(attachments, "single-440k", 0.5f)
            assertEquals(1f, attachments[0].progress, 0.001f)
        } finally {
            mainScope.cancel()
            server.shutdown()
        }
    }

    @Test
    fun `uploadClient shortens readTimeout from 90s and fails promptly on stalled response`() = runBlocking {
        val api = HostApiService(
            context = context,
            okHttpClient = OkHttpClient(),
            gatewayUrlProvider = { "http://127.0.0.1:1" },
            tokenProvider = { "tok-timeout-123456" }
        )
        val defaultClient = api.createUploadClient(hasFallback = false, sentByCall = ConcurrentHashMap())
        assertEquals(HostApiService.UPLOAD_CHUNK_READ_TIMEOUT_MS.toInt(), defaultClient.readTimeoutMillis)
        assertTrue("readTimeout must be shorter than 90s", defaultClient.readTimeoutMillis < 90_000)

        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return MockResponse().setSocketPolicy(SocketPolicy.NO_RESPONSE)
            }
        }
        server.start()
        try {
            val base = server.url("/").toString().trimEnd('/')
            val timeoutApi = HostApiService(
                context = context,
                okHttpClient = OkHttpClient(),
                gatewayUrlProvider = { base },
                tokenProvider = { "tok-timeout-123456" }
            ).apply {
                uploadReadTimeoutMsOverride = 250L
            }
            val payload = ByteArray(16 * 1024) { 0x11 }
            val startMs = System.currentTimeMillis()
            try {
                timeoutApi.uploadAttachmentChunked(
                    agentId = "main",
                    filename = "stalled.jpg",
                    totalSize = payload.size.toLong(),
                    streamProvider = { ByteArrayInputStream(payload) },
                    onProgress = {}
                )
                fail("Expected SocketTimeoutException when response stalls")
            } catch (e: SocketTimeoutException) {
                val elapsed = System.currentTimeMillis() - startMs
                assertNotNull(e.message)
                assertTrue("Expected fast read timeout (< 5000ms), took ${elapsed}ms", elapsed < 5_000L)
            }
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `single-chunk upload replays with same uploadId after drop when host advertised idempotency`() = runBlocking {
        val payload = ByteArray(32 * 1024) { 0x22 }
        val calls = AtomicInteger(0)
        val seenUploadIds = Collections.synchronizedList(mutableListOf<String>())
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val url = request.requestUrl ?: return MockResponse().setResponseCode(404)
                if (url.encodedPath == "/local/attachments/upload") {
                    val uid = url.queryParameter("uploadId").orEmpty()
                    seenUploadIds.add(uid)
                    val n = calls.incrementAndGet()
                    // Call 1: seed idempotency support on this host base
                    if (n == 1) {
                        return MockResponse()
                            .setResponseCode(200)
                            .addHeader("X-RokBot-Upload-Idempotent", "1")
                            .setBody("""{"committedPath":"/uploads/seed.bin"}""")
                    }
                    // Call 2 (first attempt of second upload): drop response after request
                    if (n == 2) {
                        return MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
                    }
                    // Call 3 (retry of second upload): succeed with same uploadId
                    return MockResponse()
                        .setResponseCode(200)
                        .addHeader("X-RokBot-Upload-Idempotent", "1")
                        .setBody("""{"committedPath":"/uploads/retried.jpg"}""")
                }
                return MockResponse().setResponseCode(404)
            }
        }
        server.start()
        try {
            val base = server.url("/").toString().trimEnd('/')
            val api = HostApiService(
                context = context,
                okHttpClient = OkHttpClient(),
                gatewayUrlProvider = { base },
                tokenProvider = { "tok-idem-single-12345" }
            )
            val seedCommitted = api.uploadAttachmentChunked(
                agentId = "main",
                filename = "seed.bin",
                totalSize = 1024L,
                streamProvider = { ByteArrayInputStream(ByteArray(1024)) },
                uploadId = "seed-id",
                onProgress = {}
            )
            assertEquals("/uploads/seed.bin", seedCommitted)

            val committed = api.uploadAttachmentChunked(
                agentId = "main",
                filename = "18761.jpg",
                totalSize = payload.size.toLong(),
                streamProvider = { ByteArrayInputStream(payload) },
                uploadId = "fixed-upload-id-793",
                onProgress = {}
            )
            assertEquals("/uploads/retried.jpg", committed)
            assertEquals(listOf("seed-id", "fixed-upload-id-793", "fixed-upload-id-793"), seenUploadIds)
        } finally {
            server.shutdown()
        }
    }
}
