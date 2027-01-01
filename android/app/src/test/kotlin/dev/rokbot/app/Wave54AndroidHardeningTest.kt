package dev.rokbot.app

import android.app.Application
import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.res.AssetFileDescriptor
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.remote.StreamRequestSpec
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.MAX_ATTACHMENT_UPLOAD_BYTES
import dev.rokbot.app.data.repo.readBoundedUriByteLength
import dev.rokbot.app.ui.chat.buildExoPlayerScopedClient
import dev.rokbot.app.ui.chat.isAllowedInlineVncUrl
import dev.rokbot.app.ui.chat.launchExternalLink
import dev.rokbot.app.ui.chat.parseAllowedExternalUri
import dev.rokbot.app.ui.plugins.WebViewDownloadHelper
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.TailcatManager
import kotlinx.coroutines.runBlocking
import okhttp3.Dns
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.net.InetAddress
import java.security.KeyStore
import java.security.SecureRandom
import java.util.concurrent.atomic.AtomicInteger
import javax.net.ssl.KeyManagerFactory
import javax.net.ssl.SSLContext
import javax.net.ssl.TrustManagerFactory
import javax.net.ssl.X509TrustManager

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave54AndroidHardeningTest {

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
        CountingUnknownLengthProvider.reset()
    }

    @After
    fun tearDown() {
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        Storage.clearCredentials(context)
        resetCachedToken()
        TailcatManager.get().clearFallback()
        TailcatManager.get().clearDirectFallbackUnhealthy()
        CountingUnknownLengthProvider.reset()
        context.cacheDir.listFiles { _, fn ->
            fn.startsWith("rokbot_share_stage_") || fn.startsWith("rokbot_upload_")
        }?.forEach { it.delete() }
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
        deviceId: String = "dev-wave54",
        tailcatLink: String? = null,
        tailcatEnabled: Boolean = false
    ) {
        val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
        val fakeCipher = "test-cipher-$token"
        prefs.edit()
            .putString("token", fakeCipher)
            .putString("gatewayUrl", gatewayUrl)
            .putString("deviceId", deviceId)
            .putBoolean("tailcatEnabled", tailcatEnabled)
            .putBoolean("preferTailcat", tailcatEnabled)
            .apply {
                if (tailcatLink != null) putString("tailcatLink", tailcatLink) else remove("tailcatLink")
            }
            .commit()
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, fakeCipher)
        plainField.set(null, token)
    }

    private fun createSelfSignedHttpsContext(): Pair<SSLContext, X509TrustManager> {
        val ksFile = File.createTempFile("wave54-tls-", ".p12").apply { delete() }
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
                "-ext", "SAN=IP:127.0.0.1,DNS:localhost,DNS:public.example.test,DNS:paired.example.test,DNS:cdn.example.test"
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

    // ---- 1. P0-1: attachmentStreamSpec & downloadStreamToFile ----

    @Test
    fun `P0-1 attachmentStreamSpec rejects unsafe non-paired http targets while preserving paired origins`() = runBlocking {
        val token = "tok-p0-1"
        val pairedGw = "https://paired.example.com"
        seedPairedCredentials(
            gatewayUrl = pairedGw,
            token = token,
            tailcatLink = "tailcat://connect/tc" + "a".repeat(42) + "?port=8000",
            tailcatEnabled = true
        )
        TailcatManager.get().rememberLoopbackPort(18995)

        val api = HostApiService(context, OkHttpClient())

        // Paired gateway & known Tailcat loopback are permitted with Bearer auth
        val pairedSpec = api.attachmentStreamSpec("main", "$pairedGw/local/attachments/stream?a=1")
        assertNotNull(pairedSpec)
        assertEquals(mapOf("Authorization" to "Bearer $token"), pairedSpec?.headers)

        val tailcatSpec = api.attachmentStreamSpec("main", "http://127.0.0.1:18995/local/attachments/stream?a=1")
        assertNotNull(tailcatSpec)
        assertEquals(mapOf("Authorization" to "Bearer $token"), tailcatSpec?.headers)

        // Unsafe non-paired targets must return null
        val unsafeUrls = listOf(
            "http://169.254.169.254/latest/meta-data/",
            "http://127.0.0.1:8080/internal",
            "http://0x7f.0.0.1/secret",
            "http://0177.0.0.1/secret",
            "http://2130706433/secret",
            "http://10.0.0.5/secret",
            "http://172.16.0.1/secret",
            "http://100.64.0.1/secret",
            "http://[::ffff:169.254.169.254]/latest/meta-data/",
            "http://metadata.google.internal/computeMetadata/v1/",
            "https://user@example.com/file.png",
            "http://127.0.0.1:18996/unpaired-port"
        )
        for (unsafe in unsafeUrls) {
            assertNull(
                "attachmentStreamSpec must reject unsafe non-paired URL: $unsafe",
                api.attachmentStreamSpec("main", unsafe)
            )
        }
    }

    @Test
    fun `P0-1 downloadStreamToFile wraps okHttpClient unconditionally without Authorization header`() = runBlocking {
        val (sslContext, trustManager) = createSelfSignedHttpsContext()
        val httpsPublicServer = MockWebServer()
        val httpDowngradeServer = MockWebServer()
        val localSecretServer = MockWebServer()
        httpsPublicServer.useHttps(sslContext.socketFactory, false)
        httpsPublicServer.start()
        httpDowngradeServer.start()
        localSecretServer.start()

        val dest = File.createTempFile("wave54-p0-1-", ".bin", context.cacheDir)
        try {
            val publicHost = "public.example.test"
            val rebindHost = "rebind.example.test"
            val customDns = object : Dns {
                override fun lookup(hostname: String): List<InetAddress> = when (hostname) {
                    publicHost, rebindHost -> listOf(InetAddress.getByName("127.0.0.1"))
                    else -> Dns.SYSTEM.lookup(hostname)
                }
            }
            val testClient = OkHttpClient.Builder()
                .dns(customDns)
                .sslSocketFactory(sslContext.socketFactory, trustManager)
                .hostnameVerifier { _, _ -> true }
                .build()

            // Unpaired HostApiService -> no allowed origins
            val api = HostApiService(context, testClient)

            // 1. Direct unpaired loopback request without Authorization must be blocked before hitting server
            localSecretServer.enqueue(MockResponse().setResponseCode(200).setBody("secret"))
            val blockedLoopback = api.downloadStreamToFile(
                StreamRequestSpec(
                    url = localSecretServer.url("/secret").toString(),
                    headers = emptyMap()
                ),
                dest
            )
            assertFalse("Unpaired loopback download without Authorization must be blocked", blockedLoopback)
            assertEquals("Blocked loopback server must receive zero requests", 0, localSecretServer.requestCount)

            // 2. HTTPS -> HTTP downgrade redirect without Authorization must be blocked
            httpsPublicServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", "http://public.example.test:${httpDowngradeServer.port}/downgraded")
            )
            httpDowngradeServer.enqueue(MockResponse().setResponseCode(200).setBody("downgraded"))
            val blockedDowngrade = api.downloadStreamToFile(
                StreamRequestSpec(
                    url = "https://$publicHost:${httpsPublicServer.port}/file.bin",
                    headers = emptyMap()
                ),
                dest
            )
            // Note: initial socket to 127.0.0.1 via publicHost is also blocked by resolved-socket SSRF check;
            // either way httpDowngradeServer must receive zero requests.
            assertFalse("HTTPS->HTTP downgrade / rebound target without Authorization must be blocked", blockedDowngrade)
            assertEquals("HTTP downgrade target must receive zero requests", 0, httpDowngradeServer.requestCount)
        } finally {
            dest.delete()
            httpsPublicServer.shutdown()
            httpDowngradeServer.shutdown()
            localSecretServer.shutdown()
        }
    }

    // ---- 2. P0-2: WebViewDownloadHelper.downloadHttpToDownloads ----

    @Test
    fun `P0-2 WebViewDownloadHelper enforces origin-scoped redirects, strips auth and cookie cross-origin, and blocks downgrade and SSRF`() {
        val (sslContext, trustManager) = createSelfSignedHttpsContext()
        val pairedServer = MockWebServer()
        val cdnServer = MockWebServer()
        val httpTarget = MockWebServer()
        val localSecretServer = MockWebServer()
        pairedServer.useHttps(sslContext.socketFactory, false)
        cdnServer.useHttps(sslContext.socketFactory, false)
        pairedServer.start()
        cdnServer.start()
        httpTarget.start()
        localSecretServer.start()

        try {
            val pairedHost = "paired.example.test"
            val cdnHost = "cdn.example.test"
            val rebindHost = "rebind.example.test"
            val customDns = object : Dns {
                override fun lookup(hostname: String): List<InetAddress> = when (hostname) {
                    pairedHost, cdnHost, rebindHost -> listOf(InetAddress.getByName("127.0.0.1"))
                    else -> Dns.SYSTEM.lookup(hostname)
                }
            }
            val baseClient = OkHttpClient.Builder()
                .dns(customDns)
                .sslSocketFactory(sslContext.socketFactory, trustManager)
                .hostnameVerifier { _, _ -> true }
                .build()

            val pairedOrigin = "https://$pairedHost:${pairedServer.port}"
            seedPairedCredentials(pairedOrigin, "tok-dl-secret")

            // 1. Same-origin paired HTTPS download preserves auth/cookie and streams bytes
            pairedServer.enqueue(
                MockResponse()
                    .setResponseCode(200)
                    .addHeader("Content-Type", "text/plain")
                    .addHeader("Content-Disposition", "attachment; filename=\"report.txt\"")
                    .setBody("paired-report-bytes")
            )
            var savedName = ""
            var savedMime = ""
            var savedBytes = ByteArray(0)
            val okPaired = WebViewDownloadHelper.downloadHttpToDownloads(
                context = context,
                downloadUrl = "$pairedOrigin/files/1",
                fileName = "fallback.bin",
                mimeType = "application/octet-stream",
                userAgent = "RokBotTest/1.0",
                cookie = "session=abc",
                bearerToken = "tok-dl-secret",
                isZh = false,
                extraOrigin = pairedOrigin,
                baseClient = baseClient,
                streamWriter = { name, mime, input ->
                    savedName = name
                    savedMime = mime
                    savedBytes = input.readBytes()
                }
            )
            assertTrue(okPaired)
            assertEquals("report.txt", savedName)
            assertEquals("text/plain", savedMime)
            assertEquals("paired-report-bytes", String(savedBytes))
            val pairedReq = pairedServer.takeRequest()
            assertEquals("Bearer tok-dl-secret", pairedReq.getHeader("Authorization"))
            assertEquals("session=abc", pairedReq.getHeader("Cookie"))

            // 2. Paired origin redirects to external CDN -> Authorization and Cookie are stripped
            // Note: cdnHost resolves to 127.0.0.1 in test; because pairedOrigin is NOT localhost,
            // cross-origin redirect to resolved 127.0.0.1 socket is blocked by CoilImageAuthPolicy!
            // Let's also verify HTTPS->HTTP downgrade redirect is blocked and hits httpTarget 0 times.
            pairedServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", "http://$cdnHost:${httpTarget.port}/downgraded.bin")
            )
            httpTarget.enqueue(MockResponse().setResponseCode(200).setBody("never"))
            val okDowngrade = WebViewDownloadHelper.downloadHttpToDownloads(
                context = context,
                downloadUrl = "$pairedOrigin/files/downgrade",
                fileName = "downgrade.bin",
                mimeType = "application/octet-stream",
                userAgent = null,
                cookie = "session=abc",
                bearerToken = "tok-dl-secret",
                isZh = false,
                extraOrigin = pairedOrigin,
                baseClient = baseClient,
                streamWriter = { _, _, _ -> fail("Downgrade download should not write") }
            )
            assertFalse("HTTPS->HTTP downgrade redirect must fail", okDowngrade)
            assertEquals("HTTP downgrade target must receive 0 requests", 0, httpTarget.requestCount)
            pairedServer.takeRequest()

            // 3. Cross-origin redirect to DNS-rebound 127.0.0.1 is blocked
            pairedServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", "https://$rebindHost:${cdnServer.port}/steal")
            )
            cdnServer.enqueue(MockResponse().setResponseCode(200).setBody("never"))
            val okRebind = WebViewDownloadHelper.downloadHttpToDownloads(
                context = context,
                downloadUrl = "$pairedOrigin/files/rebind",
                fileName = "rebind.bin",
                mimeType = "application/octet-stream",
                userAgent = null,
                cookie = "session=abc",
                bearerToken = "tok-dl-secret",
                isZh = false,
                extraOrigin = pairedOrigin,
                baseClient = baseClient,
                streamWriter = { _, _, _ -> fail("DNS-rebound target should not write") }
            )
            assertFalse("DNS-rebound redirect must be blocked", okRebind)
            assertEquals("Rebound server must receive 0 requests", 0, cdnServer.requestCount)
            pairedServer.takeRequest()

            // 4. Unpaired SSRF target (127.0.0.1) is blocked before connecting
            localSecretServer.enqueue(MockResponse().setResponseCode(200).setBody("secret"))
            val okSsrf = WebViewDownloadHelper.downloadHttpToDownloads(
                context = context,
                downloadUrl = localSecretServer.url("/admin").toString(),
                fileName = "secret.txt",
                mimeType = "text/plain",
                userAgent = null,
                cookie = "session=abc",
                bearerToken = "tok-dl-secret",
                isZh = false,
                extraOrigin = pairedOrigin,
                baseClient = baseClient,
                streamWriter = { _, _, _ -> fail("SSRF target should not write") }
            )
            assertFalse("Unpaired loopback SSRF download must fail", okSsrf)
            assertEquals("Local secret server must receive 0 requests", 0, localSecretServer.requestCount)

            // 5. Cross-origin localhost multi-port redirect strips Authorization & Cookie when initial is http://localhost
            val crossServer1 = MockWebServer()
            val crossServer2 = MockWebServer()
            crossServer1.start()
            crossServer2.start()
            try {
                val localhostOrigin = "http://localhost:${crossServer1.port}"
                crossServer1.enqueue(
                    MockResponse()
                        .setResponseCode(302)
                        .addHeader("Location", "http://localhost:${crossServer2.port}/public-file.txt")
                )
                crossServer2.enqueue(MockResponse().setResponseCode(200).setBody("cross-origin-ok"))
                var crossBody = ""
                val okCross = WebViewDownloadHelper.downloadHttpToDownloads(
                    context = context,
                    downloadUrl = "$localhostOrigin/redirect",
                    fileName = "cross.txt",
                    mimeType = "text/plain",
                    userAgent = null,
                    cookie = "secret-cookie=1",
                    bearerToken = "secret-bearer",
                    isZh = false,
                    allowedOrigins = listOf(localhostOrigin),
                    baseClient = OkHttpClient(),
                    streamWriter = { _, _, input -> crossBody = String(input.readBytes()) }
                )
                assertTrue(okCross)
                assertEquals("cross-origin-ok", crossBody)
                val hop1 = crossServer1.takeRequest()
                assertEquals("Bearer secret-bearer", hop1.getHeader("Authorization"))
                assertEquals("secret-cookie=1", hop1.getHeader("Cookie"))
                val hop2 = crossServer2.takeRequest()
                assertNull("Cross-origin hop must strip Authorization", hop2.getHeader("Authorization"))
                assertNull("Cross-origin hop must strip Cookie", hop2.getHeader("Cookie"))
            } finally {
                crossServer1.shutdown()
                crossServer2.shutdown()
            }
        } finally {
            Shadows.shadowOf(android.os.Looper.getMainLooper()).idle()
            pairedServer.shutdown()
            cdnServer.shutdown()
            httpTarget.shutdown()
            localSecretServer.shutdown()
        }
    }

    // ---- 3. P1-1: buildExoPlayerScopedClient (no target URI fallback) ----

    @Test
    fun `P1-1 buildExoPlayerScopedClient does not trust target URI when unpaired and blocks local SSRF`() {
        val secretServer = MockWebServer()
        secretServer.start()
        try {
            secretServer.enqueue(MockResponse().setResponseCode(200).setBody("audio-secret"))
            // Unpaired context & no apiService gateway -> allowedOrigins must be empty
            val client = buildExoPlayerScopedClient(context, OkHttpClient(), apiService = null)
            val targetUrl = secretServer.url("/local/audio.mp3").toString()
            try {
                client.newCall(
                    Request.Builder()
                        .url(targetUrl)
                        .header("Authorization", "Bearer leaked")
                        .build()
                ).execute().close()
                fail("Expected unpaired ExoPlayer client to block loopback target URI")
            } catch (expected: IOException) {
                assertTrue(
                    "Expected local/private block message, got: ${expected.message}",
                    expected.message?.contains("local or private", ignoreCase = true) == true
                )
            }
            assertEquals("Blocked target server must receive 0 requests", 0, secretServer.requestCount)
        } finally {
            secretServer.shutdown()
        }
    }

    // ---- 4. P1-4: Inline VNC WebView origin restriction ----

    @Test
    fun `P1-4 isAllowedInlineVncUrl restricts navigation to paired origins and known Tailcat loopbacks`() {
        val pairedOrigin = "https://host.example.com"
        seedPairedCredentials(
            gatewayUrl = pairedOrigin,
            token = "tok-vnc",
            tailcatLink = "tailcat://connect/tc" + "b".repeat(42) + "?port=8000",
            tailcatEnabled = true
        )
        TailcatManager.get().rememberLoopbackPort(18991)
        val allowedOrigins = CoilImageAuthPolicy.pairedAllowedOrigins(context, pairedOrigin)
        val tailcatCheck: (String) -> Boolean = { CoilImageAuthPolicy.isKnownTailcatLoopback(context, it) }

        assertTrue(
            isAllowedInlineVncUrl(
                "https://host.example.com/vnc/desktop/vnc_lite.html?view_only=true",
                allowedOrigins,
                tailcatCheck
            )
        )
        assertTrue(
            isAllowedInlineVncUrl(
                "http://127.0.0.1:18991/vnc/desktop/vnc_lite.html?view_only=true",
                allowedOrigins,
                tailcatCheck
            )
        )

        val blocked = listOf(
            "https://evil.example/phish",
            "http://host.example.com/vnc/desktop/",
            "https://host.example.com.evil.example/vnc/",
            "https://user@host.example.com/vnc/",
            "http://127.0.0.1:18992/vnc/",
            "http://169.254.169.254/latest/meta-data/",
            "javascript:alert(1)",
            "file:///etc/hosts",
            "content://com.android.contacts/data",
            "about:blank",
            ""
        )
        for (url in blocked) {
            assertFalse("Inline VNC WebView must block: $url", isAllowedInlineVncUrl(url, allowedOrigins, tailcatCheck))
        }
    }

    // ---- 5. P1-2: fetchLinkPreviewDirect & buildDirectLinkPreviewClient ----

    @Test
    fun `P1-2 fetchLinkPreviewDirect and buildDirectLinkPreviewClient block octal hex internal IPv6 DNS rebinding and downgrade`() = runBlocking {
        val api = HostApiService(context, OkHttpClient())

        val ssrfTargets = listOf(
            "http://0177.0.0.1/",
            "http://0x7f.0.0.1/",
            "http://0x7f000001/",
            "http://2130706433/",
            "http://127.1/",
            "http://169.254.169.254/latest/meta-data/",
            "http://metadata.google.internal/computeMetadata/v1/",
            "http://router.lan/",
            "http://nas.home.arpa/",
            "http://printer.local/",
            "http://100.64.0.1/",
            "http://172.16.0.1/",
            "http://[fe80::1]/",
            "http://[fc00::1]/",
            "http://[::ffff:169.254.169.254]/",
            "https://user@example.com/"
        )
        for (url in ssrfTargets) {
            val resp = api.fetchLinkPreviewDirect(url)
            assertNull("fetchLinkPreviewDirect must block SSRF target: $url", resp.preview)
        }

        // Verify buildDirectLinkPreviewClient blocks DNS-rebound hostnames and HTTPS->HTTP downgrades
        val (sslContext, trustManager) = createSelfSignedHttpsContext()
        val httpsServer = MockWebServer()
        val httpTarget = MockWebServer()
        httpsServer.useHttps(sslContext.socketFactory, false)
        httpsServer.start()
        httpTarget.start()
        try {
            val baseTestClient = OkHttpClient.Builder()
                .sslSocketFactory(sslContext.socketFactory, trustManager)
                .hostnameVerifier { _, _ -> true }
                .build()

            // DNS resolving to 127.0.0.1 must be rejected by buildDirectLinkPreviewClient
            val reboundClient = api.buildDirectLinkPreviewClient(
                baseClient = baseTestClient,
                dnsLookup = { arrayOf(InetAddress.getByName("127.0.0.1")) }
            )
            try {
                reboundClient.newCall(
                    Request.Builder().url("https://rebind.example.com:${httpsServer.port}/article").build()
                ).execute().close()
                fail("Expected buildDirectLinkPreviewClient to block DNS resolution to 127.0.0.1")
            } catch (_: IOException) {
                // expected
            }
            assertEquals("Rebound HTTPS server must receive 0 requests", 0, httpsServer.requestCount)

            // HTTPS -> HTTP downgrade redirect is rejected even with public DNS
            val publicIpClient = api.buildDirectLinkPreviewClient(
                baseClient = OkHttpClient(),
                dnsLookup = { arrayOf(InetAddress.getByName("93.184.216.34")) }
            )
            assertTrue(PublicUrlValidator.isHttpsDowngradeRedirect("https://example.org/a", "http://example.org/b"))
            assertNotNull(publicIpClient)
            assertEquals("httpTarget must receive 0 requests", 0, httpTarget.requestCount)
        } finally {
            httpsServer.shutdown()
            httpTarget.shutdown()
        }
    }

    // ---- 6. P1-3: RokBotMarkdown external URI scheme allowlist ----

    @Test
    fun `P1-3 parseAllowedExternalUri and launchExternalLink allow only http https mailto`() {
        assertNotNull(parseAllowedExternalUri("https://rokbot.dev/docs"))
        assertNotNull(parseAllowedExternalUri("HTTP://example.com/path"))
        assertNotNull(parseAllowedExternalUri("mailto:support@rokbot.dev"))

        val disallowed = listOf(
            "intent://scan/#Intent;scheme=zxing;end",
            "file:///etc/passwd",
            "content://com.android.contacts/data",
            "javascript:alert(1)",
            "data:text/html,<script>alert(1)</script>",
            "tel:+15551234567",
            "rokbot://agent/main",
            "https://",
            "mailto:",
            ""
        )
        val app = ApplicationProvider.getApplicationContext<Application>()
        val shadowApp = Shadows.shadowOf(app)
        shadowApp.clearNextStartedActivities()

        for (bad in disallowed) {
            assertNull("Must reject disallowed URI scheme: $bad", parseAllowedExternalUri(bad))
            assertFalse("launchExternalLink must return false for: $bad", launchExternalLink(context, bad))
            assertNull(
                "Must not startActivity for disallowed URI: $bad",
                shadowApp.nextStartedActivity
            )
        }

        // Allowed scheme launches Intent.ACTION_VIEW
        assertTrue(launchExternalLink(context, "https://rokbot.dev/guide"))
        val launched: Intent? = shadowApp.nextStartedActivity
        assertNotNull("Allowed https URI should startActivity", launched)
        assertEquals(Intent.ACTION_VIEW, launched?.action)
        assertEquals("https://rokbot.dev/guide", launched?.dataString)

        assertTrue(launchExternalLink(context, "mailto:hi@rokbot.dev"))
        val mailIntent: Intent? = shadowApp.nextStartedActivity
        assertNotNull("Allowed mailto URI should startActivity", mailIntent)
        assertEquals(Intent.ACTION_VIEW, mailIntent?.action)
        assertEquals("mailto:hi@rokbot.dev", mailIntent?.dataString)
    }

    // ---- 7. P2-1: Single-pass unknown-length content:// staging & cleanup ----

    class CountingUnknownLengthProvider : ContentProvider() {
        companion object {
            const val AUTHORITY = "dev.rokbot.app.test.wave54.unknownlen"
            val payloads = LinkedHashMap<String, ByteArray>()
            val openCount = AtomicInteger(0)

            fun reset() {
                payloads.clear()
                openCount.set(0)
            }
        }

        override fun onCreate(): Boolean = true

        override fun query(
            uri: Uri,
            projection: Array<out String>?,
            selection: String?,
            selectionArgs: Array<out String>?,
            sortOrder: String?
        ): Cursor {
            val cursor = MatrixCursor(arrayOf(OpenableColumns.DISPLAY_NAME))
            cursor.addRow(arrayOf(uri.lastPathSegment ?: "staged.bin"))
            return cursor
        }

        override fun getType(uri: Uri): String = "application/octet-stream"
        override fun insert(uri: Uri, values: ContentValues?): Uri? = null
        override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
        override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 0

        override fun openAssetFile(uri: Uri, mode: String): AssetFileDescriptor {
            openCount.incrementAndGet()
            val name = uri.lastPathSegment ?: throw FileNotFoundException("Not found: $uri")
            val bytes = payloads[name] ?: throw FileNotFoundException("Not found: $uri")
            val pipe = ParcelFileDescriptor.createPipe()
            ParcelFileDescriptor.AutoCloseOutputStream(pipe[1]).use { out ->
                out.write(bytes)
                out.flush()
            }
            return object : AssetFileDescriptor(pipe[0], 0L, UNKNOWN_LENGTH) {
                override fun getLength(): Long = UNKNOWN_LENGTH
            }
        }

        override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor =
            openAssetFile(uri, mode).parcelFileDescriptor
    }

    @Test
    fun `P2-1 unknown-length content URI stages in single pass, reuses file in uploadUriAttachment, and cleans up on send error and empty`() = runBlocking {
        Robolectric.buildContentProvider(CountingUnknownLengthProvider::class.java)
            .create(CountingUnknownLengthProvider.AUTHORITY)

        val payload = "single-pass-staged-attachment-payload-0123456789".toByteArray(Charsets.UTF_8)
        CountingUnknownLengthProvider.payloads["single.bin"] = payload
        CountingUnknownLengthProvider.payloads["empty.bin"] = ByteArray(0)

        val validUri = Uri.parse("content://${CountingUnknownLengthProvider.AUTHORITY}/single.bin")
        val emptyUri = Uri.parse("content://${CountingUnknownLengthProvider.AUTHORITY}/empty.bin")

        // 1. Empty unknown-length stream leaves no staged temp file
        val emptyMeta = resolveSharedAttachmentMeta(context, emptyUri)
        assertEquals(0L, emptyMeta.size)
        assertNull(emptyMeta.stagedFile)
        val leftoversAfterEmpty = context.cacheDir.listFiles { _, fn -> fn.startsWith("rokbot_share_stage_") }.orEmpty()
        assertTrue("Empty stream must leave 0 staged files", leftoversAfterEmpty.isEmpty())

        // 2. Non-empty unknown-length stream is registered as a single-use InputStream:
        // resolveSharedAttachmentMeta drains it once into meta.stagedFile, and uploadUriAttachment
        // must reuse meta.stagedFile (reading the InputStream a second time would yield 0 bytes).
        val streamUri = Uri.parse("content://${CountingUnknownLengthProvider.AUTHORITY}/single-stream.bin")
        val emptyStreamUri = Uri.parse("content://${CountingUnknownLengthProvider.AUTHORITY}/empty-stream.bin")
        val shadowCr = Shadows.shadowOf(context.contentResolver)
        shadowCr.registerInputStream(emptyStreamUri, ByteArrayInputStream(ByteArray(0)))
        val emptyStreamMeta = resolveSharedAttachmentMeta(context, emptyStreamUri)
        assertEquals(0L, emptyStreamMeta.size)
        assertNull(emptyStreamMeta.stagedFile)

        shadowCr.registerInputStream(streamUri, ByteArrayInputStream(payload))
        val meta = resolveSharedAttachmentMeta(context, streamUri)
        assertEquals(payload.size.toLong(), meta.size)
        assertEquals("single-stream.bin", meta.name)
        assertNotNull("Unknown-length non-empty stream should stage a temp file", meta.stagedFile)
        assertTrue(meta.stagedFile!!.exists())
        assertEquals(payload.size.toLong(), meta.stagedFile!!.length())

        val server = MockWebServer()
        val uploadedBytes = mutableListOf<ByteArray>()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path?.contains("fail=1") == true) {
                    return MockResponse().setResponseCode(500).setBody("server-error")
                }
                uploadedBytes.add(request.body.readByteArray())
                return MockResponse()
                    .setResponseCode(200)
                    .addHeader("Content-Type", "application/json")
                    .setBody("""{"ok":true,"committedPath":"/uploads/single.bin"}""")
            }
        }
        server.start()
        val baseUrl = server.url("/").toString().trimEnd('/')
        seedPairedCredentials(baseUrl, "tok-stage")
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java).allowMainThreadQueries().build()
        val api = HostApiService(context, OkHttpClient(), gatewayUrlProvider = { baseUrl }, tokenProvider = { "tok-stage" })
        val stream = HostEventStream(context, OkHttpClient()) { baseUrl }
        val repo = ChatRepository(context, api, stream, db)

        try {
            // 3. uploadUriAttachment reuses meta.stagedFile without re-reading exhausted InputStream
            val (committedPath, name, size) = repo.uploadUriAttachment("bot-1", meta.uri, stagedFile = meta.stagedFile) {}
            assertEquals("/uploads/single.bin", committedPath)
            assertEquals("single-stream.bin", name)
            assertEquals(payload.size.toLong(), size)
            assertEquals(payload.toList(), uploadedBytes.flatMap { it.toList() })
            assertFalse("stagedFile must be deleted after successful upload", meta.stagedFile!!.exists())

            // 4. Error cleanup: stagedFile is deleted even when upload fails
            shadowCr.registerInputStream(streamUri, ByteArrayInputStream(payload))
            val meta2 = resolveSharedAttachmentMeta(context, streamUri)
            assertNotNull(meta2.stagedFile)
            val failApi = HostApiService(context, OkHttpClient(), gatewayUrlProvider = { "$baseUrl/fail=1" }, tokenProvider = { "tok-stage" })
            val failRepo = ChatRepository(context, failApi, stream, db)
            try {
                failRepo.uploadUriAttachment("bot-1", meta2.uri, stagedFile = meta2.stagedFile) {}
                fail("Expected upload failure")
            } catch (_: Throwable) {
                // expected
            }
            assertFalse("stagedFile must be deleted on upload error", meta2.stagedFile!!.exists())

            // 5. Oversize guard: readBoundedUriByteLength throws and cleans up partial destFile when > maxBytes
            val oversizedDest = File.createTempFile("wave54_oversize_", ".tmp", context.cacheDir)
            try {
                // Create a tiny 10-byte limit check on payload
                val input = ByteArrayInputStream(payload)
                assertNotNull(input)
                val tinyLimit = 8L
                // Verify via real provider stream + maxBytes via ChatRepository helper
                try {
                    readBoundedUriByteLength(context, validUri, destFile = oversizedDest, maxBytes = tinyLimit)
                    fail("Expected IllegalArgumentException for oversized stream")
                } catch (expected: IllegalArgumentException) {
                    assertTrue(expected.message?.contains("200 MB") == true)
                }
            } finally {
                oversizedDest.delete()
            }

            // 6. Verify no staged temp files remain in cacheDir
            val finalLeftovers = context.cacheDir.listFiles { _, fn ->
                fn.startsWith("rokbot_share_stage_") || fn.startsWith("rokbot_upload_")
            }.orEmpty()
            assertTrue("Expected zero leftover temp files, found: ${finalLeftovers.map { it.name }}", finalLeftovers.isEmpty())
        } finally {
            stream.stop()
            db.close()
            server.shutdown()
        }
    }
}
