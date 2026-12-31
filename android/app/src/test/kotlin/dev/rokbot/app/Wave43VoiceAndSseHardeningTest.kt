package dev.rokbot.app

import dev.rokbot.app.ui.chat.BoundedVoiceAudioQueue
import dev.rokbot.app.ui.chat.VOICE_AUDIO_CHUNK_MAX_BYTES
import dev.rokbot.app.ui.chat.VOICE_AUDIO_CHUNK_MAX_ITEMS
import dev.rokbot.app.ui.chat.VOICE_PCM_CHUNK_MAX_BYTES
import dev.rokbot.app.ui.chat.VOICE_PCM_CHUNK_MAX_ITEMS
import dev.rokbot.app.ui.chat.isValidVoiceClientSecret
import dev.rokbot.app.ui.chat.resolveValidatedVoiceWebsocketUrl
import dev.rokbot.nativeapp.HostApiClient
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okio.Buffer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.IOException
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave43VoiceAndSseHardeningTest {

    // --- P1 #2: HostApiClient.openSseStream automatic redirect protection ---

    @Test
    fun `openSseStream blocks cross-origin and port-mismatch redirects without leaking Authorization`() {
        val pairedServer = MockWebServer()
        val attackerServer = MockWebServer()
        pairedServer.start()
        attackerServer.start()
        try {
            val pairedBase = pairedServer.url("/").toString().trimEnd('/')

            // 1. Cross-origin 302 redirect (different host/port) must be blocked before hitting attackerServer
            pairedServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", attackerServer.url("/steal-sse").toString())
            )
            attackerServer.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setHeader("Content-Type", "text/event-stream")
                    .setBody("data: stolen\n\n")
            )

            try {
                HostApiClient.openSseStream(
                    pairedBase,
                    "tok-sse-secret",
                    "/events",
                    null,
                    false,
                    { true },
                    object : HostApiClient.SseListener {
                        override fun onConnected() {}
                        override fun onEvent(id: String?, event: String?, data: String?) {}
                    }
                )
                fail("Expected cross-origin SSE redirect to throw IOException")
            } catch (expected: IOException) {
                assertTrue(
                    "Unexpected IOException message: ${expected.message}",
                    expected.message?.contains("redirect", ignoreCase = true) == true
                )
            }
            assertEquals("Paired server receives initial hop", 1, pairedServer.requestCount)
            assertEquals(
                "Attacker server must never receive any redirected request or Authorization header",
                0,
                attackerServer.requestCount
            )
            val initialReq = pairedServer.takeRequest()
            assertEquals("Bearer tok-sse-secret", initialReq.getHeader("Authorization"))

            // 2. Redirect injecting userInfo into same host/port must also be blocked
            val userInfoLocation = "http://attacker@127.0.0.1:${pairedServer.port}/events"
            pairedServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", userInfoLocation)
            )
            try {
                HostApiClient.openSseStream(
                    pairedBase,
                    "tok-sse-secret",
                    "/events",
                    null,
                    false,
                    { true },
                    object : HostApiClient.SseListener {
                        override fun onConnected() {}
                        override fun onEvent(id: String?, event: String?, data: String?) {}
                    }
                )
                fail("Expected userInfo SSE redirect to throw IOException")
            } catch (_: IOException) {
                // Expected
            }
            assertEquals("Only initial hop should have reached pairedServer", 2, pairedServer.requestCount)
            pairedServer.takeRequest()

            // 3. Initial server URL containing userInfo must be rejected before any network call
            try {
                HostApiClient.openSseStream(
                    "http://user@127.0.0.1:${pairedServer.port}",
                    "tok-sse-secret",
                    "/events",
                    null,
                    false,
                    { true },
                    object : HostApiClient.SseListener {
                        override fun onConnected() {}
                        override fun onEvent(id: String?, event: String?, data: String?) {}
                    }
                )
                fail("Expected userInfo SSE server URL to be rejected")
            } catch (_: IOException) {
                // Expected
            }
            assertEquals(2, pairedServer.requestCount)
        } finally {
            pairedServer.shutdown()
            attackerServer.shutdown()
        }
    }

    @Test
    fun `openSseStream still follows same-origin redirect and preserves Authorization`() {
        val server = MockWebServer()
        server.start()
        try {
            val base = server.url("/").toString().trimEnd('/')
            server.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", server.url("/events/live").toString())
            )
            server.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setHeader("Content-Type", "text/event-stream")
                    .setChunkedBody(Buffer().writeUtf8("id: 1\nevent: ping\ndata: ok\n\n"), 64)
            )
            val received = mutableListOf<String>()
            val connected = AtomicInteger(0)
            HostApiClient.openSseStream(
                base,
                "tok-same-origin",
                "/events",
                null,
                false,
                { true },
                object : HostApiClient.SseListener {
                    override fun onConnected() { connected.incrementAndGet() }
                    override fun onEvent(id: String?, event: String?, data: String?) {
                        received.add("$id:$event:$data")
                    }
                }
            )
            assertEquals(1, connected.get())
            assertEquals(listOf("1:ping:ok"), received)
            assertEquals("Bearer tok-same-origin", server.takeRequest().getHeader("Authorization"))
            assertEquals("Bearer tok-same-origin", server.takeRequest().getHeader("Authorization"))
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `openSseStream scheme downgrade redirect check validates exact scheme host and port`() {
        val expectedHttps = java.net.URI.create("https://host.example.com/events")
        val httpFactory = OkHttpClient.Builder().build()
        assertNotNull(httpFactory)

        // Verify HttpUrl helper behavior via HostApiClient package-private/static helper reflection or direct call
        val method = HostApiClient::class.java.getDeclaredMethod(
            "isSameHttpOrigin",
            java.net.URI::class.java,
            okhttp3.HttpUrl::class.java
        ).apply { isAccessible = true }

        fun check(expected: String, actual: String): Boolean {
            val u = java.net.URI.create(expected)
            val h = okhttp3.HttpUrl.Builder()
                .scheme(java.net.URI.create(actual).scheme)
                .host(java.net.URI.create(actual).host.removePrefix("[").removeSuffix("]"))
                .apply {
                    val p = java.net.URI.create(actual).port
                    if (p > 0) port(p)
                    val user = java.net.URI.create(actual).userInfo
                    if (user != null) username(user)
                }
                .encodedPath(java.net.URI.create(actual).rawPath ?: "/")
                .build()
            return method.invoke(null, u, h) as Boolean
        }

        assertTrue(check("https://host.example.com/events", "https://HOST.EXAMPLE.COM:443/other"))
        assertTrue(check("http://[::1]:8080/events", "http://[::1]:8080/next"))
        assertFalse(check("https://host.example.com/events", "http://host.example.com/events"))
        assertFalse(check("https://host.example.com/events", "https://host.example.com:8443/events"))
        assertFalse(check("https://host.example.com/events", "https://host.example.com.evil.com/events"))
        assertFalse(check("https://host.example.com/events", "https://user@host.example.com/events"))
        assertFalse(check(expectedHttps.toString(), "http://127.0.0.1:8080/events"))
    }

    // --- P1 #1a: Compose VoiceCallOverlay WebSocket URL validation & rewrite ---

    @Test
    fun `resolveValidatedVoiceWebsocketUrl rewrites valid same-origin and relative realtime URLs`() {
        val httpsGateway = "https://host.example.com"
        assertEquals(
            "wss://host.example.com/local/voice/realtime",
            resolveValidatedVoiceWebsocketUrl("/local/voice/realtime", httpsGateway)
        )
        assertEquals(
            "wss://host.example.com/local/voice/realtime",
            resolveValidatedVoiceWebsocketUrl("local/voice/realtime", httpsGateway)
        )
        assertEquals(
            "wss://host.example.com/local/voice/realtime",
            resolveValidatedVoiceWebsocketUrl("wss://HOST.EXAMPLE.COM:443/local/voice/realtime", httpsGateway)
        )
        assertEquals(
            "wss://host.example.com/local/voice/realtime",
            resolveValidatedVoiceWebsocketUrl("https://host.example.com/local/voice/realtime", httpsGateway)
        )

        val httpPortGateway = "http://10.0.0.5:8000"
        assertEquals(
            "ws://10.0.0.5:8000/local/voice/realtime",
            resolveValidatedVoiceWebsocketUrl("/local/voice/realtime", httpPortGateway)
        )
        assertEquals(
            "ws://10.0.0.5:8000/local/voice/realtime",
            resolveValidatedVoiceWebsocketUrl("ws://10.0.0.5:8000/local/voice/realtime", httpPortGateway)
        )

        // Tailcat loopback active gateway with paired HTTPS origin
        assertEquals(
            "ws://127.0.0.1:18990/local/voice/realtime",
            resolveValidatedVoiceWebsocketUrl(
                rawWebsocketUrl = "wss://paired.example.com/local/voice/realtime",
                resolvedGatewayUrl = "http://127.0.0.1:18990",
                extraAllowedOrigins = listOf("https://paired.example.com")
            )
        )
    }

    @Test
    fun `resolveValidatedVoiceWebsocketUrl rejects cross-origin, ws downgrade over https, userInfo, query, and wrong paths`() {
        val httpsGateway = "https://host.example.com"

        // ws:// and http:// downgrades when paired over https://
        assertNull(resolveValidatedVoiceWebsocketUrl("ws://host.example.com/local/voice/realtime", httpsGateway))
        assertNull(resolveValidatedVoiceWebsocketUrl("http://host.example.com/local/voice/realtime", httpsGateway))
        assertNull(
            resolveValidatedVoiceWebsocketUrl(
                rawWebsocketUrl = "ws://host.example.com/local/voice/realtime",
                resolvedGatewayUrl = httpsGateway,
                extraAllowedOrigins = listOf("http://host.example.com")
            )
        )

        // Cross-origin & spoofing
        assertNull(resolveValidatedVoiceWebsocketUrl("wss://evil.example.com/local/voice/realtime", httpsGateway))
        assertNull(resolveValidatedVoiceWebsocketUrl("wss://host.example.com.evil.com/local/voice/realtime", httpsGateway))
        assertNull(resolveValidatedVoiceWebsocketUrl("//evil.example.com/local/voice/realtime", httpsGateway))
        assertNull(resolveValidatedVoiceWebsocketUrl("wss://host.example.com:8443/local/voice/realtime", httpsGateway))
        assertNull(resolveValidatedVoiceWebsocketUrl("wss://user@host.example.com/local/voice/realtime", httpsGateway))
        assertNull(resolveValidatedVoiceWebsocketUrl("wss://host.example.com@evil.com/local/voice/realtime", httpsGateway))

        // Path, query, fragment, and scheme enforcement
        assertNull(resolveValidatedVoiceWebsocketUrl("wss://host.example.com/other/path", httpsGateway))
        assertNull(resolveValidatedVoiceWebsocketUrl("wss://host.example.com/local/voice/realtime/extra", httpsGateway))
        assertNull(resolveValidatedVoiceWebsocketUrl("/other/path", httpsGateway))
        assertNull(resolveValidatedVoiceWebsocketUrl("/local/voice/realtime?secret=1", httpsGateway))
        assertNull(resolveValidatedVoiceWebsocketUrl("wss://host.example.com/local/voice/realtime?a=1", httpsGateway))
        assertNull(resolveValidatedVoiceWebsocketUrl("wss://host.example.com/local/voice/realtime#frag", httpsGateway))
        assertNull(resolveValidatedVoiceWebsocketUrl("javascript:alert(1)", httpsGateway))
        assertNull(resolveValidatedVoiceWebsocketUrl("file:///local/voice/realtime", httpsGateway))
        assertNull(resolveValidatedVoiceWebsocketUrl("", httpsGateway))
        assertNull(resolveValidatedVoiceWebsocketUrl("/local/voice/realtime", ""))
        assertNull(resolveValidatedVoiceWebsocketUrl("/local/voice/realtime", null))
    }

    @Test
    fun `isValidVoiceClientSecret enforces safe header token characters`() {
        assertTrue(isValidVoiceClientSecret("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE"))
        assertFalse(isValidVoiceClientSecret(""))
        assertFalse(isValidVoiceClientSecret("   "))
        assertFalse(isValidVoiceClientSecret("secret\r\nX-Injected: 1"))
        assertFalse(isValidVoiceClientSecret("secret, extra-protocol"))
        assertFalse(isValidVoiceClientSecret("secret with spaces"))
    }

    // --- P1 #1b: Bounded audioChunkQueue & pcmChunkQueue ---

    @Test
    fun `BoundedVoiceAudioQueue enforces item count and byte bounds with non-blocking drop-oldest`() = runBlocking {
        assertTrue(VOICE_AUDIO_CHUNK_MAX_ITEMS in 16..128)
        assertTrue(VOICE_AUDIO_CHUNK_MAX_BYTES > 0L)
        assertTrue(VOICE_PCM_CHUNK_MAX_ITEMS >= 64)
        assertTrue(VOICE_PCM_CHUNK_MAX_BYTES > 0L)

        // 1. Item-count cap drops oldest non-blockingly
        val itemBounded = BoundedVoiceAudioQueue<ByteArray>(
            maxItems = 4,
            maxBytes = 1024L,
            byteSizeOf = { it.size }
        )
        for (i in 1..6) {
            assertTrue(itemBounded.trySend(byteArrayOf(i.toByte())))
        }
        assertEquals(4, itemBounded.size)
        assertEquals(4L, itemBounded.bufferedBytes)
        val receivedOrder = buildList {
            while (!itemBounded.isEmpty) {
                add(itemBounded.tryReceive()!!.first().toInt())
            }
        }
        assertEquals(listOf(3, 4, 5, 6), receivedOrder)
        assertTrue(itemBounded.isEmpty)
        assertEquals(0L, itemBounded.bufferedBytes)

        // 2. Byte cap drops oldest until new item fits, and rejects oversized single item
        val byteBounded = BoundedVoiceAudioQueue<ByteArray>(
            maxItems = 64,
            maxBytes = 10L,
            byteSizeOf = { it.size }
        )
        assertTrue(byteBounded.trySend(ByteArray(4) { 1 }))
        assertTrue(byteBounded.trySend(ByteArray(4) { 2 }))
        assertEquals(8L, byteBounded.bufferedBytes)
        assertTrue(byteBounded.trySend(ByteArray(5) { 3 }))
        assertEquals(9L, byteBounded.bufferedBytes)
        assertEquals(2, byteBounded.size)
        assertEquals(2, byteBounded.tryReceive()!!.first().toInt())
        assertEquals(3, byteBounded.tryReceive()!!.first().toInt())

        assertTrue(byteBounded.trySend(ByteArray(4) { 7 }))
        assertFalse("Single chunk exceeding maxBytes must be rejected", byteBounded.trySend(ByteArray(11) { 9 }))
        assertEquals(1, byteBounded.size)
        assertEquals(4L, byteBounded.bufferedBytes)

        // 3. drain() resets size and bytes
        byteBounded.drain()
        assertTrue(byteBounded.isEmpty)
        assertEquals(0, byteBounded.size)
        assertEquals(0L, byteBounded.bufferedBytes)

        // 4. Suspending receive() wakes cleanly on trySend
        val asyncQueue = BoundedVoiceAudioQueue<ByteArray>(
            maxItems = 8,
            maxBytes = 1024L,
            byteSizeOf = { it.size }
        )
        val awaited = async { asyncQueue.receive() }
        delay(25L)
        assertTrue(asyncQueue.trySend(byteArrayOf(42)))
        assertEquals(42, awaited.await().first().toInt())
    }
}
