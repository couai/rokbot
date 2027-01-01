package dev.rokbot.app

import android.content.Context
import android.util.Base64
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.RokBotApp
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.StreamRequestSpec
import dev.rokbot.nativeapp.GatewayEndpointRouter
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.TailcatManager
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.mockwebserver.SocketPolicy
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.util.Collections
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
class TailcatRoutingAndUploadSpeedTest {

    private lateinit var context: Context

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("rokbot_native", Context.MODE_PRIVATE).edit().clear().commit()
        resetCachedToken()
        TailcatManager.get().clearFallback()
        TailcatManager.get().clearDirectFallbackUnhealthy()
    }

    @After
    fun tearDown() {
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        Storage.clearCredentials(context)
        resetCachedToken()
        TailcatManager.get().clearFallback()
        TailcatManager.get().clearDirectFallbackUnhealthy()
    }

    private fun seedPairedCredentials(gatewayUrl: String, token: String, deviceId: String) {
        val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
        val fakeCipher = "test-cipher-$token"
        prefs.edit()
            .putString("token", fakeCipher)
            .putString("gatewayUrl", gatewayUrl)
            .putString("deviceId", deviceId)
            .putBoolean("tailcatEnabled", false)
            .putBoolean("preferTailcat", false)
            .remove("tailcatLink")
            .remove("reportedGatewayUrl")
            .commit()
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, fakeCipher)
        plainField.set(null, token)
    }

    private fun resetCachedToken() {
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, null)
        plainField.set(null, null)
    }

    @Test
    fun `preferTailcat defaults to false and direct HTTPS is chosen when user did not opt into Tailcat`() {
        assertFalse(Storage.isPreferTailcat(context))

        val tcLink = "tailcat://connect/tc" + "a".repeat(42) + "?port=8000"
        Storage.setTailcatLink(context, tcLink, true)
        Storage.setReportedGatewayUrl(context, "https://prokbot.cosfoc.com")

        // Even with a discovered tailcatLink, preferTailcat defaults to false so public HTTPS is primary.
        assertFalse(
            TailcatManager.shouldUseTailcatRoute(
                Storage.isTailcatEnabled(context),
                Storage.isPreferTailcat(context),
                Storage.getDirectFallbackUrl(context)
            )
        )
        assertEquals("https://prokbot.cosfoc.com", GatewayEndpointRouter.resolveGatewayBaseUrl(context))
        assertEquals("direct", TailcatManager.get().getRouteDescriptor(context))
    }

    @Test
    fun `preferTailcat can be toggled and directFallbackUnhealthy toggles cooldown`() {
        val tm = TailcatManager.get()
        assertFalse(Storage.isPreferTailcat(context))

        Storage.setPreferTailcat(context, true)
        assertTrue(Storage.isPreferTailcat(context))

        Storage.setPreferTailcat(context, false)
        assertFalse(Storage.isPreferTailcat(context))

        assertFalse(tm.isDirectFallbackUnhealthy())
        tm.markDirectFallbackUnhealthy(10_000L)
        assertTrue(tm.isDirectFallbackUnhealthy())
        tm.resetRecoveryBackoff()
        assertFalse(tm.isDirectFallbackUnhealthy())
    }

    @Test
    fun `uploadAttachmentChunked streams 2MiB binary chunks concurrently and falls back to base64 JSON on 404`() = runBlocking {
        val totalSize = 4 * 1024 * 1024 + 512 * 1024 // 4.5 MiB -> 3 chunks (2M + 2M + 512K)
        val payload = ByteArray(totalSize) { idx -> ((idx * 17 + 3) and 0xFF).toByte() }
        val receivedChunks = ConcurrentHashMap<Long, ByteArray>()
        val binaryCalls = AtomicInteger(0)
        val legacyCalls = AtomicInteger(0)

        val binaryServer = MockWebServer()
        binaryServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val url = request.requestUrl ?: return MockResponse().setResponseCode(404)
                if (url.encodedPath == "/local/attachments/upload") {
                    binaryCalls.incrementAndGet()
                    val offset = url.queryParameter("offset")?.toLongOrNull() ?: -1L
                    val bytes = request.body.readByteArray()
                    receivedChunks[offset] = bytes
                    val totalReceived = receivedChunks.values.sumOf { it.size }
                    val committed = if (totalReceived >= totalSize) """{"committedPath":"/tmp/big.bin"}""" else "{}"
                    return MockResponse().setResponseCode(200).setBody(committed)
                }
                return MockResponse().setResponseCode(404)
            }
        }
        binaryServer.start()
        try {
            val base = binaryServer.url("/").toString().trimEnd('/')
            val api = HostApiService(
                context = context,
                okHttpClient = OkHttpClient(),
                gatewayUrlProvider = { base },
                tokenProvider = { "tok-123456789012345678" }
            )
            var lastProgress = 0f
            val committed = api.uploadAttachmentChunked(
                agentId = "main",
                filename = "big.bin",
                totalSize = totalSize.toLong(),
                streamProvider = { ByteArrayInputStream(payload) },
                onProgress = { lastProgress = it }
            )
            assertEquals("/tmp/big.bin", committed)
            assertEquals(3, binaryCalls.get())
            assertEquals(1f, lastProgress, 0.001f)
            val reassembled = ByteArray(totalSize)
            receivedChunks.forEach { (off, bytes) ->
                System.arraycopy(bytes, 0, reassembled, off.toInt(), bytes.size)
            }
            assertArrayEquals(payload, reassembled)
        } finally {
            binaryServer.shutdown()
        }

        // Legacy fallback when /local/attachments/upload returns 404
        val legacyReceived = ConcurrentHashMap<Long, ByteArray>()
        val legacyServer = MockWebServer()
        legacyServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                if (path == "/local/attachments/upload") {
                    return MockResponse().setResponseCode(404)
                }
                if (path == "/api/uploadAttachmentChunk") {
                    legacyCalls.incrementAndGet()
                    val obj = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
                    val offset = obj["offset"]!!.jsonPrimitive.content.toLong()
                    val b64 = obj["bytesBase64"]!!.jsonPrimitive.content
                    val decoded = Base64.decode(b64, Base64.DEFAULT)
                    legacyReceived[offset] = decoded
                    val totalReceived = legacyReceived.values.sumOf { it.size }
                    val committed = if (totalReceived >= totalSize) """{"committedPath":"/tmp/legacy.bin"}""" else "{}"
                    return MockResponse().setResponseCode(200).setBody(committed)
                }
                return MockResponse().setResponseCode(404)
            }
        }
        legacyServer.start()
        try {
            val base = legacyServer.url("/").toString().trimEnd('/')
            val api = HostApiService(
                context = context,
                okHttpClient = OkHttpClient(),
                gatewayUrlProvider = { base },
                tokenProvider = { "tok-123456789012345678" }
            )
            val committed = api.uploadAttachmentChunked(
                agentId = "main",
                filename = "legacy.bin",
                totalSize = totalSize.toLong(),
                streamProvider = { ByteArrayInputStream(payload) },
                onProgress = {}
            )
            assertEquals("/tmp/legacy.bin", committed)
            assertEquals(3, legacyCalls.get())
            val reassembled = ByteArray(totalSize)
            legacyReceived.forEach { (off, bytes) ->
                System.arraycopy(bytes, 0, reassembled, off.toInt(), bytes.size)
            }
            assertArrayEquals(payload, reassembled)
            assertEquals(3, legacyReceived.size)
        } finally {
            legacyServer.shutdown()
        }
    }

    @Test
    fun `legacy attachment RPC fallback sends chunks strictly sequentially by offset`() = runBlocking {
        val totalSize = 4 * 1024 * 1024 + 512 * 1024
        val payload = ByteArray(totalSize) { 0x2A }
        val observedOffsets = java.util.Collections.synchronizedList(mutableListOf<Long>())

        val legacyServer = MockWebServer()
        legacyServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.requestUrl?.encodedPath.orEmpty()
                if (path == "/local/attachments/upload") {
                    return MockResponse().setResponseCode(404)
                }
                if (path == "/api/uploadAttachmentChunk") {
                    val obj = Json.parseToJsonElement(request.body.readUtf8()).jsonObject
                    val offset = obj["offset"]!!.jsonPrimitive.content.toLong()
                    observedOffsets.add(offset)
                    val committed = if (observedOffsets.size == 3) """{"committedPath":"/tmp/seq.bin"}""" else "{}"
                    return MockResponse().setResponseCode(200).setBody(committed)
                }
                return MockResponse().setResponseCode(404)
            }
        }
        legacyServer.start()
        try {
            val base = legacyServer.url("/").toString().trimEnd('/')
            val api = HostApiService(
                context = context,
                okHttpClient = OkHttpClient(),
                gatewayUrlProvider = { base },
                tokenProvider = { "tok-123456789012345678" }
            )
            val committed = api.uploadAttachmentChunked(
                agentId = "main",
                filename = "seq.bin",
                totalSize = totalSize.toLong(),
                streamProvider = { ByteArrayInputStream(payload) },
                onProgress = {}
            )
            assertEquals("/tmp/seq.bin", committed)
            assertEquals(listOf(0L, 2L * 1024 * 1024, 4L * 1024 * 1024), observedOffsets)
        } finally {
            legacyServer.shutdown()
        }
    }

    @Test
    fun `markFallbackActive and clear wipe directFallbackUnhealthy and router stays on directFallback`() {
        val tm = TailcatManager.get()
        val tcLink = "tailcat://connect/tc" + "b".repeat(42) + "?port=8000"
        Storage.setTailcatLink(context, tcLink, true)
        Storage.setReportedGatewayUrl(context, "https://prokbot.cosfoc.com")

        tm.markDirectFallbackUnhealthy(15_000L)
        assertTrue(tm.isDirectFallbackUnhealthy())

        tm.markFallbackActive(15_000L)
        assertFalse(tm.isDirectFallbackUnhealthy())
        assertTrue(tm.isFallbackActive())
        assertEquals("https://prokbot.cosfoc.com", GatewayEndpointRouter.resolveGatewayBaseUrl(context))

        tm.clearFallback()
        tm.markDirectFallbackUnhealthy(15_000L)
        assertTrue(tm.isDirectFallbackUnhealthy())
        tm.clear()
        assertFalse(tm.isDirectFallbackUnhealthy())
        assertFalse(tm.isFallbackActive())
    }

    @Test
    fun `uploadAttachmentChunked reports monotonic progress across concurrent binary workers`() = runBlocking {
        val totalSize = 6 * 1024 * 1024
        val payload = ByteArray(totalSize) { 0x33 }
        val progressSamples = Collections.synchronizedList(mutableListOf<Float>())

        val binaryServer = MockWebServer()
        val binaryChunks = HashMap<Long, ByteArray>()
        val chunkLock = Any()
        binaryServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val url = request.requestUrl ?: return MockResponse().setResponseCode(404)
                if (url.encodedPath == "/local/attachments/upload") {
                    val offset = url.queryParameter("offset")?.toLongOrNull() ?: 0L
                    val bodyBytes = request.body.readByteArray()
                    val done = synchronized(chunkLock) {
                        binaryChunks[offset] = bodyBytes
                        binaryChunks.values.sumOf { it.size }
                    }
                    val body = if (done >= totalSize) """{"committedPath":"/tmp/mono.bin"}""" else "{}"
                    return MockResponse().setResponseCode(200).setBody(body)
                }
                return MockResponse().setResponseCode(404)
            }
        }
        binaryServer.start()
        try {
            val base = binaryServer.url("/").toString().trimEnd('/')
            val api = HostApiService(
                context = context,
                okHttpClient = OkHttpClient(),
                gatewayUrlProvider = { base },
                tokenProvider = { "tok-123456789012345678" }
            )
            val committed = api.uploadAttachmentChunked(
                agentId = "main",
                filename = "mono.bin",
                totalSize = totalSize.toLong(),
                streamProvider = { ByteArrayInputStream(payload) },
                onProgress = { progressSamples.add(it) }
            )
            assertEquals("committedPath mismatch", "/tmp/mono.bin", committed)
            assertEquals("progress sample count mismatch: $progressSamples", 3, progressSamples.size)
            for (i in 1 until progressSamples.size) {
                assertTrue(
                    "progress decreased at index $i: $progressSamples",
                    progressSamples[i] >= progressSamples[i - 1]
                )
            }
            assertEquals("final progress mismatch: $progressSamples", 1f, progressSamples.last(), 0.001f)
        } finally {
            binaryServer.shutdown()
        }
    }

    @Test
    fun `uploadAttachmentChunked does not replay non-idempotent single-chunk upload after drop`() = runBlocking {
        // Single-chunk binary upload against a Host WITHOUT X-RokBot-Upload-Idempotent: 1
        // dropping after request receipt must NOT replay even with a recoverable route.
        val smallPayload = ByteArray(1024) { 0x44 }
        val nonIdempotentCalls = AtomicInteger(0)
        val nonIdempotentServer = MockWebServer()
        nonIdempotentServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.requestUrl?.encodedPath == "/local/attachments/upload") {
                    nonIdempotentCalls.incrementAndGet()
                    return MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
                }
                return MockResponse().setResponseCode(404)
            }
        }
        nonIdempotentServer.start()
        try {
            val base = nonIdempotentServer.url("/").toString().trimEnd('/')
            seedPairedCredentials(base, "tok-nonidem-123456", "dev-nonidem")
            val api = HostApiService(
                context = context,
                okHttpClient = OkHttpClient()
            )
            try {
                api.uploadAttachmentChunked(
                    agentId = "main",
                    filename = "single.bin",
                    totalSize = smallPayload.size.toLong(),
                    streamProvider = { ByteArrayInputStream(smallPayload) },
                    onProgress = {}
                )
                fail("Expected IOException when non-idempotent committing chunk drops")
            } catch (_: IOException) {
                // expected
            }
            assertEquals("non-idempotent single chunk call count", 1, nonIdempotentCalls.get())
        } finally {
            nonIdempotentServer.shutdown()
        }
    }

    @Test
    fun `uploadAttachmentChunked does not replay non-idempotent parallel chunk after drop`() = runBlocking {
        // Parallel binary chunk against a Host WITHOUT X-RokBot-Upload-Idempotent: 1 must also NOT replay
        // once sent, because any out-of-order chunk can complete the upload.
        val threeChunkPayload = ByteArray(5 * 1024 * 1024) { 0x55 }
        val parallelNoIdemChunk1Calls = AtomicInteger(0)
        val parallelNoIdemServer = MockWebServer()
        parallelNoIdemServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val url = request.requestUrl ?: return MockResponse().setResponseCode(404)
                if (url.encodedPath == "/local/attachments/upload") {
                    val off = url.queryParameter("offset")?.toLongOrNull() ?: -1L
                    if (off == 0L) {
                        return MockResponse().setResponseCode(200).setBody("{}")
                    }
                    if (off == 2L * 1024 * 1024) {
                        parallelNoIdemChunk1Calls.incrementAndGet()
                        return MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
                    }
                    return MockResponse().setResponseCode(200).setBody("{}")
                }
                return MockResponse().setResponseCode(404)
            }
        }
        parallelNoIdemServer.start()
        try {
            val base = parallelNoIdemServer.url("/").toString().trimEnd('/')
            seedPairedCredentials(base, "tok-pno-123456", "dev-pno")
            val api = HostApiService(context = context, okHttpClient = OkHttpClient())
            try {
                api.uploadAttachmentChunked(
                    agentId = "main",
                    filename = "parallel-noidem.bin",
                    totalSize = threeChunkPayload.size.toLong(),
                    streamProvider = { ByteArrayInputStream(threeChunkPayload) },
                    onProgress = {}
                )
                fail("Expected IOException when parallel chunk drops on non-idempotent host")
            } catch (_: IOException) {
                // expected
            }
            assertEquals("non-idempotent parallel chunk1 call count", 1, parallelNoIdemChunk1Calls.get())
        } finally {
            parallelNoIdemServer.shutdown()
        }
    }

    @Test
    fun `uploadAttachmentChunked replays idempotent parallel chunk safely when header advertised`() = runBlocking {
        // Binary chunk against a Host WITH X-RokBot-Upload-Idempotent: 1 CAN safely replay after drop.
        val threeChunkPayload = ByteArray(5 * 1024 * 1024) { 0x55 }
        val idempotentChunk1Calls = AtomicInteger(0)
        val idempotentReceived = HashMap<Long, ByteArray>()
        val idemLock = Any()
        val idempotentServer = MockWebServer()
        idempotentServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val url = request.requestUrl ?: return MockResponse().setResponseCode(404)
                if (url.encodedPath == "/local/attachments/upload") {
                    val off = url.queryParameter("offset")?.toLongOrNull() ?: -1L
                    if (off == 2L * 1024 * 1024 && idempotentChunk1Calls.incrementAndGet() == 1) {
                        return MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
                    }
                    val bodyBytes = request.body.readByteArray()
                    val done = synchronized(idemLock) {
                        idempotentReceived[off] = bodyBytes
                        idempotentReceived.values.sumOf { it.size }
                    }
                    val body = if (done >= threeChunkPayload.size) """{"committedPath":"/tmp/idem.bin"}""" else "{}"
                    return MockResponse()
                        .setResponseCode(200)
                        .addHeader("X-RokBot-Upload-Idempotent", "1")
                        .setBody(body)
                }
                return MockResponse().setResponseCode(404)
            }
        }
        idempotentServer.start()
        try {
            val base = idempotentServer.url("/").toString().trimEnd('/')
            seedPairedCredentials(base, "tok-idem-123456", "dev-idem")
            val api = HostApiService(context = context, okHttpClient = OkHttpClient())
            val committed = api.uploadAttachmentChunked(
                agentId = "main",
                filename = "parallel-idem.bin",
                totalSize = threeChunkPayload.size.toLong(),
                streamProvider = { ByteArrayInputStream(threeChunkPayload) },
                onProgress = {}
            )
            assertEquals("idempotent committedPath", "/tmp/idem.bin", committed)
            assertEquals("idempotent chunk1 call count", 2, idempotentChunk1Calls.get())
        } finally {
            idempotentServer.shutdown()
        }
    }

    @Test
    fun `uploadAttachmentChunked aborts recovery if active account switches mid-upload`() = runBlocking {
        val totalSize = 3 * 1024 * 1024 // 2 chunks (2M + 1M)
        val payload = ByteArray(totalSize) { 0x66 }
        val switchedHostCalls = AtomicInteger(0)

        val secondHostServer = MockWebServer()
        secondHostServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                switchedHostCalls.incrementAndGet()
                return MockResponse().setResponseCode(200).setBody("""{"committedPath":"/tmp/wrong-host.bin"}""")
            }
        }
        secondHostServer.start()

        val firstHostServer = MockWebServer()
        firstHostServer.start()
        val firstHostUrl = firstHostServer.url("/").toString().trimEnd('/')
        val secondHostUrl = secondHostServer.url("/").toString().trimEnd('/')

        firstHostServer.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val url = request.requestUrl ?: return MockResponse().setResponseCode(404)
                if (url.encodedPath == "/local/attachments/upload") {
                    val off = url.queryParameter("offset")?.toLongOrNull() ?: -1L
                    if (off == 0L) {
                        // Simulate user switching active account while upload is in flight.
                        seedPairedCredentials(secondHostUrl, "tok-account-B", "dev-B")
                        return MockResponse()
                            .setResponseCode(200)
                            .addHeader("X-RokBot-Upload-Idempotent", "1")
                            .setBody("{}")
                    }
                    return MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
                }
                return MockResponse().setResponseCode(404)
            }
        }

        try {
            seedPairedCredentials(firstHostUrl, "tok-account-A", "dev-A")
            val api = HostApiService(context = context, okHttpClient = OkHttpClient())
            try {
                api.uploadAttachmentChunked(
                    agentId = "main",
                    filename = "acct-switch.bin",
                    totalSize = totalSize.toLong(),
                    streamProvider = { ByteArrayInputStream(payload) },
                    onProgress = {}
                )
                fail("Expected IOException when account switches mid-upload")
            } catch (_: IOException) {
                // expected
            }
            assertEquals(0, switchedHostCalls.get())
        } finally {
            runCatching { firstHostServer.shutdown() }
            secondHostServer.shutdown()
        }
    }

    @Test
    fun `downloadStreamToFile fails over from unreachable primary url to fallbackUrl and marks direct unhealthy`() = runBlocking {
        val fallbackServer = MockWebServer()
        val expectedBytes = "hello-fallback-stream".toByteArray(Charsets.UTF_8)
        fallbackServer.enqueue(
            MockResponse()
                .setResponseCode(200)
                .setBody(okio.Buffer().write(expectedBytes))
        )
        fallbackServer.start()

        val closedServer = MockWebServer()
        closedServer.start()
        val closedUrl = closedServer.url("/local/attachments/stream?agentId=main&path=a.txt").toString()
        closedServer.shutdown()

        try {
            val primaryOrigin = closedUrl.substringBefore("/local/")
            val fallbackOrigin = fallbackServer.url("/").toString().trimEnd('/')
            val api = HostApiService(
                context = context,
                okHttpClient = OkHttpClient(),
                transferGatewayUrlsProvider = { primaryOrigin to fallbackOrigin },
                tokenProvider = { "tok-123456789012345678" }
            )
            val dest = File.createTempFile("rokbot-stream-fb-", ".txt", context.cacheDir)
            try {
                val fallbackUrl = fallbackServer.url("/local/attachments/stream?agentId=main&path=a.txt").toString()
                assertFalse(TailcatManager.get().isDirectFallbackUnhealthy())
                val ok = api.downloadStreamToFile(
                    StreamRequestSpec(
                        url = closedUrl,
                        headers = mapOf("Authorization" to "Bearer tok-123456789012345678"),
                        fallbackUrl = fallbackUrl
                    ),
                    dest
                )
                assertTrue(ok)
                assertArrayEquals(expectedBytes, dest.readBytes())
                assertTrue(TailcatManager.get().isDirectFallbackUnhealthy())
                api.invalidateGatewayCache()
            } finally {
                dest.delete()
            }
        } finally {
            fallbackServer.shutdown()
        }
    }

    @Test
    fun `onRequestFailure and stopFailoverTunnelIfDirectPreferred respect preferTailcat false`() {
        val tm = TailcatManager.get()
        val tcLink = "tailcat://connect/tc" + "c".repeat(42) + "?port=8000"
        seedPairedCredentials("https://prokbot.cosfoc.com", "tok-direct-123456", "dev-direct")
        Storage.setTailcatLink(context, tcLink, true)
        Storage.setReportedGatewayUrl(context, "https://prokbot.cosfoc.com")
        Storage.setPreferTailcat(context, false)

        assertFalse(tm.isFallbackActive())
        tm.onRequestFailure(context)
        assertFalse(
            "onRequestFailure must not activate Tailcat fallback when preferTailcat is false",
            tm.isFallbackActive()
        )
        assertEquals("direct", tm.getRouteDescriptor(context))

        tm.markDirectFallbackUnhealthy(15_000L)
        assertTrue(tm.isDirectFallbackUnhealthy())
        assertFalse(tm.stopFailoverTunnelIfDirectPreferred(context))
        assertFalse(
            "stopFailoverTunnelIfDirectPreferred must clear unhealthy direct cooldown",
            tm.isDirectFallbackUnhealthy()
        )
    }

    @Test
    fun `non-idempotent RPC POST is not replayed when loopback response drops`() = runBlocking {
        val createAgentCalls = AtomicInteger(0)
        val server = MockWebServer()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.requestUrl?.encodedPath == "/api/createAgent") {
                    createAgentCalls.incrementAndGet()
                    return MockResponse().setSocketPolicy(SocketPolicy.DISCONNECT_AFTER_REQUEST)
                }
                return MockResponse().setResponseCode(404)
            }
        }
        server.start()
        try {
            val base = server.url("/").toString().trimEnd('/')
            seedPairedCredentials(base, "tok-post-noidem-123456", "dev-post")
            Storage.setReportedGatewayUrl(context, "https://prokbot.cosfoc.com")
            val api = HostApiService(
                context = context,
                okHttpClient = OkHttpClient(),
                gatewayUrlProvider = { base },
                tokenProvider = { "tok-post-noidem-123456" }
            )
            try {
                api.createAgent(name = "TestBot")
                fail("Expected IOException when non-idempotent POST drops after request")
            } catch (_: IOException) {
                // expected
            }
            assertEquals(1, createAgentCalls.get())
        } finally {
            server.shutdown()
        }
    }
}
