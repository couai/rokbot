package dev.rokbot.app

import android.content.Context
import android.graphics.Bitmap
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.ColdStartRosterCache
import dev.rokbot.app.data.local.ColdStartRosterSnapshot
import dev.rokbot.app.data.local.HostKeyHelper
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.remote.SSE_READ_TIMEOUT_SECONDS
import dev.rokbot.app.data.remote.StreamConnectionState
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.ui.chat.buildDoubleSandboxedHtml
import dev.rokbot.app.ui.chat.isAllowedHtmlPreviewNavigation
import dev.rokbot.app.ui.chat.resolveHttpImageToCache
import dev.rokbot.nativeapp.Storage
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.async
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.security.KeyStore
import java.security.SecureRandom
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave50AndroidHardeningAndPerfTest {

    private lateinit var context: Context

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("rokbot_native", Context.MODE_PRIVATE).edit().clear().commit()
        resetCachedToken()
    }

    @After
    fun tearDown() {
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        Storage.clearCredentials(context)
        resetCachedToken()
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
            .putString("deviceId", "dev-wave50")
            .commit()
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, fakeCipher)
        plainField.set(null, token)
    }

    private fun tinyPngBytes(): ByteArray {
        val bmp = Bitmap.createBitmap(2, 2, Bitmap.Config.ARGB_8888)
        val out = ByteArrayOutputStream()
        bmp.compress(Bitmap.CompressFormat.PNG, 100, out)
        bmp.recycle()
        return out.toByteArray()
    }

    private fun createSelfSignedHttpsContext(): Pair<SSLContext, X509TrustManager> {
        val ksFile = File.createTempFile("wave50-tls-", ".p12").apply { delete() }
        try {
            val keytoolPath = File(System.getProperty("java.home"), "bin/keytool").absolutePath
            val proc = ProcessBuilder(
                keytoolPath,
                "-genkeypair",
                "-alias", "test",
                "-keyalg", "RSA",
                "-keysize", "2048",
                "-validity", "1",
                "-keystore", ksFile.absolutePath,
                "-storetype", "PKCS12",
                "-storepass", "changeit",
                "-keypass", "changeit",
                "-dname", "CN=127.0.0.1",
                "-ext", "SAN=IP:127.0.0.1,DNS:localhost"
            ).redirectErrorStream(true).start()
            val exitCode = proc.waitFor()
            assertEquals("keytool failed: ${proc.inputStream.bufferedReader().readText()}", 0, exitCode)

            val ks = KeyStore.getInstance("PKCS12").apply {
                ksFile.inputStream().use { load(it, "changeit".toCharArray()) }
            }
            val kmf = KeyManagerFactory.getInstance(KeyManagerFactory.getDefaultAlgorithm()).apply {
                init(ks, "changeit".toCharArray())
            }
            val tmf = TrustManagerFactory.getInstance(TrustManagerFactory.getDefaultAlgorithm()).apply {
                init(ks)
            }
            val sslContext = SSLContext.getInstance("TLS").apply {
                init(kmf.keyManagers, tmf.trustManagers, SecureRandom())
            }
            val trustManager = tmf.trustManagers.filterIsInstance<X509TrustManager>().first()
            return sslContext to trustManager
        } finally {
            ksFile.delete()
        }
    }

    // ---- 1. P0-2 & P1-7: Unified origin-scoped Cookie/Auth scrub, https->http downgrade block, loopback/metadata SSRF block ----

    @Test
    fun `isRestrictedLocalOrMetadataHost identifies loopback and link-local metadata addresses without DNS`() {
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("127.0.0.1"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("127.0.1.2"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("127.255.255.254"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("localhost"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("LOCALHOST."))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("sub.localhost"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("::1"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("[::1]"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("169.254.169.254"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("169.254.0.1"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("fe80::1"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("febf::1234"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("::ffff:127.0.0.1"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("::ffff:169.254.169.254"))

        assertFalse(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("8.8.8.8"))
        assertFalse(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("hub.rokbot.dev"))
        assertFalse(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("notlocalhost.example"))
        assertFalse(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("169.253.0.1"))
        assertFalse(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("fec0::1"))
        assertFalse(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost(null))
    }

    @Test
    fun `buildImageOkHttpClient strips both Authorization and Cookie cross-origin and blocks https downgrade and loopback redirect`() {
        val (sslContext, trustManager) = createSelfSignedHttpsContext()
        val httpsPaired = MockWebServer()
        val httpsExternal = MockWebServer()
        val httpTarget = MockWebServer()
        httpsPaired.useHttps(sslContext.socketFactory, false)
        httpsExternal.useHttps(sslContext.socketFactory, false)
        httpsPaired.start()
        httpsExternal.start()
        httpTarget.start()
        try {
            val pairedOrigin = "https://127.0.0.1:${httpsPaired.port}"
            val baseClient = OkHttpClient.Builder()
                .sslSocketFactory(sslContext.socketFactory, trustManager)
                .hostnameVerifier { _, _ -> true }
                .build()
            val imageClient = CoilImageAuthPolicy.buildImageOkHttpClient(
                baseClient = baseClient,
                tokenProvider = { "img-secret-token" },
                allowedOriginsProvider = { listOf(pairedOrigin) }
            )

            // 1. Cross-origin HTTPS redirect strips BOTH Authorization AND Cookie
            httpsPaired.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", "https://localhost:${httpsExternal.port}/cdn.png")
            )
            // Wait: localhost is a restricted loopback host and cross-origin from 127.0.0.1,
            // so redirecting from 127.0.0.1 to localhost must be blocked too!
            try {
                imageClient.newCall(
                    Request.Builder()
                        .url("$pairedOrigin/redir-localhost")
                        .header("Cookie", "sid=secret-cookie")
                        .build()
                ).execute().close()
                fail("Expected cross-origin redirect to localhost to be blocked")
            } catch (expected: IOException) {
                assertTrue(
                    "Expected local/metadata block message, got: ${expected.message}",
                    expected.message?.contains("local or metadata", ignoreCase = true) == true
                )
            }
            assertEquals(1, httpsPaired.requestCount)
            assertEquals(0, httpsExternal.requestCount)
            val firstReq = httpsPaired.takeRequest()
            assertEquals("Bearer img-secret-token", firstReq.getHeader("Authorization"))
            assertEquals("sid=secret-cookie", firstReq.getHeader("Cookie"))

            // 2. HTTPS -> HTTP downgrade redirect is blocked before sending plaintext request
            httpsPaired.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", "http://127.0.0.1:${httpTarget.port}/downgrade.png")
            )
            httpTarget.enqueue(MockResponse().setResponseCode(200).setBody("never"))
            try {
                imageClient.newCall(Request.Builder().url("$pairedOrigin/downgrade").build()).execute().close()
                fail("Expected https -> http downgrade redirect to be blocked")
            } catch (expected: IOException) {
                assertTrue(
                    "Expected downgrade block message, got: ${expected.message}",
                    expected.message?.contains("downgrade", ignoreCase = true) == true
                )
            }
            assertEquals(0, httpTarget.requestCount)

            // 3. Same-origin redirect on paired loopback origin succeeds and keeps Cookie + Authorization
            httpsPaired.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", "$pairedOrigin/final.png")
            )
            httpsPaired.enqueue(MockResponse().setResponseCode(200).setBody("ok"))
            imageClient.newCall(
                Request.Builder()
                    .url("$pairedOrigin/redir-same")
                    .header("Cookie", "sid=keep-me")
                    .build()
            ).execute().use { resp ->
                assertEquals(200, resp.code)
            }
            httpsPaired.takeRequest()
            val hop2 = httpsPaired.takeRequest()
            assertEquals("Bearer img-secret-token", hop2.getHeader("Authorization"))
            assertEquals("sid=keep-me", hop2.getHeader("Cookie"))
        } finally {
            runCatching { httpsPaired.shutdown() }
            runCatching { httpsExternal.shutdown() }
            runCatching { httpTarget.shutdown() }
        }
    }

    @Test
    fun `buildOriginScopedClient strips Cookie and Authorization cross-origin and blocks metadata IP redirect`() {
        val originA = MockWebServer()
        val originB = MockWebServer()
        originA.start()
        originB.start()
        try {
            val aBase = originA.url("/").toString().trimEnd('/')
            val client = CoilImageAuthPolicy.buildOriginScopedClient(
                baseClient = OkHttpClient(),
                allowedOrigins = listOf(aBase)
            )

            // 1. Cross-origin redirect to metadata IP 169.254.169.254 is blocked before any connection attempt
            originA.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", "http://169.254.169.254/latest/meta-data/iam/")
            )
            try {
                client.newCall(
                    Request.Builder()
                        .url("$aBase/img")
                        .header("Authorization", "Bearer tok")
                        .header("Cookie", "sid=abc")
                        .build()
                ).execute().close()
                fail("Expected redirect to 169.254.169.254 to be blocked")
            } catch (expected: IOException) {
                assertTrue(expected.message?.contains("local or metadata", ignoreCase = true) == true)
            }
            originA.takeRequest()

            // 2. Cross-origin redirect to 127.0.0.1 loopback is also blocked when initial origin != target
            originA.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", "http://127.0.0.1:${originB.port}/secret")
            )
            originB.enqueue(MockResponse().setResponseCode(200).setBody("nope"))
            try {
                client.newCall(Request.Builder().url("$aBase/img2").build()).execute().close()
                fail("Expected cross-origin loopback redirect to be blocked")
            } catch (expected: IOException) {
                assertTrue(expected.message?.contains("local or metadata", ignoreCase = true) == true)
            }
            assertEquals(0, originB.requestCount)
            originA.takeRequest()

            // 3. Cross-origin redirect strips both Authorization and Cookie
            originA.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", originB.url("/cdn").toString())
            )
            client.newCall(
                Request.Builder()
                    .url("$aBase/img3")
                    .header("Authorization", "Bearer tok")
                    .header("Cookie", "sid=abc")
                    .build()
            ).execute().close()
            originA.takeRequest()
            val cdnReq = originB.takeRequest()
            assertNull(cdnReq.getHeader("Authorization"))
            assertNull(cdnReq.getHeader("Cookie"))
        } finally {
            originA.shutdown()
            originB.shutdown()
        }
    }

    @Test
    fun `MediaLightbox resolveHttpImageToCache routes through origin-scoped client and blocks cross-origin loopback redirect`() = runBlocking {
        val pairedServer = MockWebServer()
        val otherLocalServer = MockWebServer()
        pairedServer.start()
        otherLocalServer.start()
        try {
            val pairedOrigin = pairedServer.url("/").toString().trimEnd('/')
            seedPairedCredentials(pairedOrigin, "lightbox-token")
            val png = tinyPngBytes()

            // Direct paired image fetch succeeds with Authorization + Cookie preserved
            pairedServer.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setHeader("Content-Type", "image/png")
                    .setBody(Buffer().write(png))
            )
            val cached = resolveHttpImageToCache(
                context = context,
                url = "$pairedOrigin/ok.png",
                headers = mapOf("Authorization" to "Bearer lightbox-token", "Cookie" to "sid=lb"),
                isVideo = false,
                baseClient = OkHttpClient()
            )
            assertNotNull("Expected valid PNG to cache cleanly", cached)
            assertTrue(cached!!.exists() && cached.length() > 0L)
            val okReq = pairedServer.takeRequest()
            assertEquals("Bearer lightbox-token", okReq.getHeader("Authorization"))
            assertEquals("sid=lb", okReq.getHeader("Cookie"))

            // Cross-origin redirect from paired origin to 127.0.0.1 loopback (different from initial localhost) is blocked
            pairedServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", "http://127.0.0.1:${otherLocalServer.port}/steal.png")
            )
            otherLocalServer.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .setHeader("Content-Type", "image/png")
                    .setBody(Buffer().write(png))
            )
            val blocked = resolveHttpImageToCache(
                context = context,
                url = "$pairedOrigin/redirect-loopback.png",
                headers = mapOf("Authorization" to "Bearer lightbox-token", "Cookie" to "sid=lb"),
                isVideo = false,
                baseClient = OkHttpClient()
            )
            assertNull("Cross-origin loopback redirect in MediaLightbox must be rejected", blocked)
            assertEquals(0, otherLocalServer.requestCount)

            // Cross-origin redirect on http://localhost -> http://localhost:<otherPort> strips Authorization and Cookie
            pairedServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", otherLocalServer.url("/cdn.png").toString())
            )
            val stripped = resolveHttpImageToCache(
                context = context,
                url = "$pairedOrigin/redirect-strip.png",
                headers = mapOf("Authorization" to "Bearer lightbox-token", "Cookie" to "sid=lb"),
                isVideo = false,
                baseClient = OkHttpClient()
            )
            assertNotNull(stripped)
            pairedServer.takeRequest()
            val cdnReq = otherLocalServer.takeRequest()
            assertNull("MediaLightbox cross-origin redirect must strip Authorization", cdnReq.getHeader("Authorization"))
            assertNull("MediaLightbox cross-origin redirect must strip Cookie", cdnReq.getHeader("Cookie"))
        } finally {
            pairedServer.shutdown()
            otherLocalServer.shutdown()
        }
    }

    // ---- 2. P1-4: HTML preview anchor fragments & script/style/textarea literal preservation ----

    @Test
    fun `isAllowedHtmlPreviewNavigation permits about_srcdoc and about_blank with optional fragments`() {
        assertTrue(isAllowedHtmlPreviewNavigation("about:srcdoc#section-1", initialLoadFinished = true))
        assertTrue(isAllowedHtmlPreviewNavigation("about:blank#top", initialLoadFinished = true))
        assertTrue(isAllowedHtmlPreviewNavigation("about:srcdoc#", initialLoadFinished = true))
        assertTrue(isAllowedHtmlPreviewNavigation("ABOUT:SRCDOC#Anchor", initialLoadFinished = false))

        assertFalse(isAllowedHtmlPreviewNavigation("about:srcdoc?q=1", initialLoadFinished = true))
        assertFalse(isAllowedHtmlPreviewNavigation("about:blank/path", initialLoadFinished = true))
        assertFalse(isAllowedHtmlPreviewNavigation("https://evil.example/#about:srcdoc", initialLoadFinished = true))
    }

    @Test
    fun `buildDoubleSandboxedHtml preserves base and CSP literals inside script style textarea and comments`() {
        val scriptSnippet = """const tpl = '<base href="https://example.com/"> <meta http-equiv="Content-Security-Policy" content="default-src *">'; const fakeHead = '<head>';"""
        val styleSnippet = """/* <base href="https://style.example/"> <meta http-equiv="Content-Security-Policy" content="*"> */"""
        val textareaSnippet = """<base href="https://ta.example/"><meta http-equiv="Content-Security-Policy" content="*">"""
        val commentSnippet = """<!-- <base href="https://comment.example/"> <meta http-equiv="Content-Security-Policy" content="*"> -->"""

        val html = """
            <!doctype html>
            <html>
            <head>
              <base href="https://attacker.example/">
              <meta http-equiv="Content-Security-Policy" content="default-src * 'unsafe-eval'">
              <script>$scriptSnippet</script>
              <style>$styleSnippet</style>
            </head>
            <body>
              $commentSnippet
              <textarea>$textareaSnippet</textarea>
              <p>Body</p>
            </body>
            </html>
        """.trimIndent()

        val wrapped = buildDoubleSandboxedHtml(html)
        val srcdocMatch = Regex("""srcdoc="([^"]*)"""").find(wrapped)
        assertNotNull(srcdocMatch)
        val decodedInner = srcdocMatch!!.groupValues[1]
            .replace("&quot;", "\"")
            .replace("&gt;", ">")
            .replace("&lt;", "<")
            .replace("&amp;", "&")

        // Real head <base> and attacker CSP must be stripped
        assertFalse(decodedInner.contains("https://attacker.example/"))
        assertFalse(decodedInner.contains("default-src * 'unsafe-eval'"))

        // Literals inside <script>, <style>, <textarea>, and HTML comments must remain intact
        assertTrue("Script literal must stay intact", decodedInner.contains(scriptSnippet))
        assertTrue("Style comment must stay intact", decodedInner.contains(styleSnippet))
        assertTrue("Textarea contents must stay intact", decodedInner.contains("<textarea>$textareaSnippet</textarea>"))
        assertTrue("HTML comment must stay intact", decodedInner.contains(commentSnippet))
    }

    // ---- 3. P1-5: HostEventStream 401 stop, authExpired emission, and origin-scoped SSE client ----

    @Test
    fun `HostEventStream stops retrying on HTTP 401, emits authExpired, and resumes only after resetSession`() = runBlocking {
        val server = MockWebServer()
        val eventsHits = AtomicInteger(0)
        val notifHits = AtomicInteger(0)
        val allowAuthorized = java.util.concurrent.atomic.AtomicBoolean(false)
        val firstEvents401 = CountDownLatch(1)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                return when (request.path) {
                    "/events" -> {
                        eventsHits.incrementAndGet()
                        if (!allowAuthorized.get()) {
                            firstEvents401.countDown()
                            MockResponse().setResponseCode(401).setBody("""{"error":"Unauthorized"}""")
                        } else {
                            MockResponse()
                                .setResponseCode(200)
                                .setHeader("Content-Type", "text/event-stream")
                                .setChunkedBody(Buffer().writeUtf8("event: ping\ndata: {}\n\n"), 64)
                        }
                    }
                    "/notifications/events" -> {
                        notifHits.incrementAndGet()
                        if (!allowAuthorized.get()) {
                            firstEvents401.await(2, TimeUnit.SECONDS)
                            MockResponse().setResponseCode(401)
                        } else {
                            MockResponse()
                                .setResponseCode(200)
                                .setHeader("Content-Type", "text/event-stream")
                                .setChunkedBody(Buffer().writeUtf8(": ok\n\n"), 64)
                        }
                    }
                    else -> MockResponse().setResponseCode(404)
                }
            }
        }
        server.start()
        val gateway = server.url("/").toString().trimEnd('/')
        seedPairedCredentials(gateway, "expired-tok")
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
        val client = OkHttpClient()
        val api = HostApiService(context, client)
        val stream = HostEventStream(context, client) { gateway }
        val repo = ChatRepository(context, api, stream, db)
        try {
            val streamAuthDeferred = async(start = CoroutineStart.UNDISPATCHED) {
                withTimeout(5_000L) { stream.authExpired.first() }
            }
            val repoAuthDeferred = async(start = CoroutineStart.UNDISPATCHED) {
                withTimeout(5_000L) { repo.authExpiredEvents.first() }
            }
            stream.start()
            stream.setForeground(true)

            streamAuthDeferred.await()
            repoAuthDeferred.await()
            delay(350L)

            assertTrue("Expected stream to enter authExpired pause", stream.isAuthExpiredPaused())
            assertEquals(StreamConnectionState.DISCONNECTED, stream.connectionState.value)
            assertEquals("Must not spin-retry /events after 401", 1, eventsHits.get())
            assertTrue("Must not spin-retry /notifications/events after 401", notifHits.get() <= 1)

            // Reconnect attempts with the same dead token must remain paused
            stream.triggerReconnect(forceRefresh = true)
            delay(200L)
            assertEquals("triggerReconnect must not retry with same expired token", 1, eventsHits.get())

            // Re-pair with a fresh token and resetSession() resumes cleanly
            allowAuthorized.set(true)
            seedPairedCredentials(gateway, "fresh-tok")
            stream.resetSession()
            withTimeout(5_000L) {
                stream.connectionState.first { it == StreamConnectionState.CONNECTED }
            }
            assertFalse("resetSession should clear authExpired pause", stream.isAuthExpiredPaused())
            assertTrue("Expected reconnect after resetSession", eventsHits.get() >= 2)
        } finally {
            firstEvents401.countDown()
            repo.closeAndAwait()
            db.close()
            server.shutdown()
        }
    }

    @Test
    fun `HostEventStream sseClient enforces origin-scoped auth scrubbing and preserves SSE read timeout`() {
        val serverA = MockWebServer()
        val serverB = MockWebServer()
        serverA.start()
        serverB.start()
        try {
            val aOrigin = serverA.url("/").toString().trimEnd('/')
            seedPairedCredentials(aOrigin, "sse-tok")
            val stream = HostEventStream(context, OkHttpClient()) { aOrigin }
            try {
                assertEquals(SSE_READ_TIMEOUT_SECONDS * 1000, stream.sseClient.readTimeoutMillis.toLong())

                // Cross-origin redirect from paired origin to 127.0.0.1 loopback is blocked
                serverA.enqueue(
                    MockResponse()
                        .setResponseCode(302)
                        .addHeader("Location", "http://127.0.0.1:${serverB.port}/events")
                )
                serverB.enqueue(MockResponse().setResponseCode(200))
                try {
                    stream.sseClient.newCall(
                        Request.Builder()
                            .url("$aOrigin/events")
                            .header("Authorization", "Bearer sse-tok")
                            .header("Cookie", "sid=sse-cookie")
                            .build()
                    ).execute().close()
                    fail("Expected sseClient to block cross-origin redirect to 127.0.0.1 loopback")
                } catch (_: IOException) {
                    // Expected
                }
                assertEquals(0, serverB.requestCount)

                // Cross-origin redirect to another port strips Authorization and Cookie
                serverA.enqueue(
                    MockResponse()
                        .setResponseCode(302)
                        .addHeader("Location", serverB.url("/events").toString())
                )
                serverB.enqueue(MockResponse().setResponseCode(200).setBody("ok"))
                stream.sseClient.newCall(
                    Request.Builder()
                        .url("$aOrigin/events-cross")
                        .header("Authorization", "Bearer sse-tok")
                        .header("Cookie", "sid=sse-cookie")
                        .build()
                ).execute().close()
                serverA.takeRequest()
                val crossReq = serverB.takeRequest()
                assertNull("sseClient cross-origin redirect must strip Authorization", crossReq.getHeader("Authorization"))
                assertNull("sseClient cross-origin redirect must strip Cookie", crossReq.getHeader("Cookie"))
            } finally {
                stream.stop()
            }
        } finally {
            serverA.shutdown()
            serverB.shutdown()
        }
    }

    // ---- 4. Perf-10: Storage.hasStoredCredentials & async ChatRepository cold-start IO ----

    @Test
    fun `Storage hasStoredCredentials avoids AndroidKeyStore and ChatRepository loads cold roster on Dispatchers IO`() = runBlocking {
        // Seed raw ciphertext in prefs WITHOUT populating sCachedTokenPlaintext (simulates cold process start)
        val gateway = "https://coldstart.rokbot.dev"
        val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
        prefs.edit()
            .putString("token", "sealed-iv.sealed-payload")
            .putString("gatewayUrl", gateway)
            .putString("deviceId", "dev-cold")
            .commit()
        resetCachedToken()

        // hasStoredCredentials must return true purely from SharedPreferences without touching Keystore
        assertTrue(Storage.hasStoredCredentials(context))
        assertNull("Storage.getLastError should remain null without Keystore error", Storage.getLastError())

        // Seed ColdStartRosterCache for the computed initial hostId
        val hostId = HostKeyHelper.hostId(gateway, "dev-cold", "")
        ColdStartRosterCache.writeSync(
            context,
            ColdStartRosterSnapshot(
                hostId = hostId,
                agents = listOf(AgentSummary(id = "bot-cold", name = "Cold Bot")),
                savedAt = System.currentTimeMillis()
            )
        )

        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java)
            .allowMainThreadQueries()
            .build()
        val client = OkHttpClient()
        val api = HostApiService(context, client)
        val stream = HostEventStream(context, client) { gateway }
        var repo: ChatRepository? = null
        try {
            // Re-seed in-memory token cache right before ChatRepository's IO warmup verifies Storage.isPaired,
            // while prefs already satisfy hasStoredCredentials synchronously at construction time.
            val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
            val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
            cipherField.set(null, "sealed-iv.sealed-payload")
            plainField.set(null, "decrypted-cold-token")

            val createdRepo = ChatRepository(context, api, stream, db)
            repo = createdRepo
            // Synchronous frame-1 paired state must be true immediately from hasStoredCredentials
            assertTrue(createdRepo.homeState.value.isPaired)

            // Cold roster cache populates asynchronously via Dispatchers.IO warmup
            withTimeout(5_000L) {
                createdRepo.homeState.first { state -> state.agents.any { it.id == "bot-cold" } }
            }
            assertEquals("Cold Bot", createdRepo.homeState.value.agents.first { it.id == "bot-cold" }.name)
        } finally {
            ColdStartRosterCache.clear(context, hostId)
            repo?.closeAndAwait() ?: stream.stopAndAwait()
            db.close()
        }
    }
}
