package dev.rokbot.app

import android.content.ContentProvider
import android.content.ContentValues
import android.content.Context
import android.content.res.AssetFileDescriptor
import android.database.Cursor
import android.database.MatrixCursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.OpenableColumns
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.local.OutboxItemEntity
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.OutboxLane
import dev.rokbot.app.data.repo.readBoundedUriByteLength
import dev.rokbot.app.ui.chat.HTML_PREVIEW_STRICT_CSP
import dev.rokbot.app.ui.chat.InlineFaviconCache
import dev.rokbot.app.ui.chat.buildDoubleSandboxedHtml
import dev.rokbot.app.ui.chat.downloadAttachmentToCacheWithProgress
import dev.rokbot.app.ui.chat.extractExternalUrls
import dev.rokbot.app.ui.chat.isPreviewableExternalUrl
import dev.rokbot.app.ui.chat.stripUnsafeHtmlHeadTags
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
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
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
class Wave53AndroidHardeningTest {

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

    private fun resetCachedToken() {
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, null)
        plainField.set(null, null)
    }

    private fun seedPairedCredentials(
        gatewayUrl: String,
        token: String,
        deviceId: String = "dev-wave53",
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
            .remove("accountUserId")
            .commit()
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, fakeCipher)
        plainField.set(null, token)
    }

    private fun extractSrcdocInner(wrapped: String): String {
        val srcdocMatch = Regex("""srcdoc="([^"]*)"""").find(wrapped)
        assertNotNull("Expected srcdoc attribute in double-sandboxed HTML", srcdocMatch)
        return srcdocMatch!!.groupValues[1]
            .replace("&quot;", "\"")
            .replace("&gt;", ">")
            .replace("&lt;", "<")
            .replace("&amp;", "&")
    }

    private fun createSelfSignedHttpsContext(): Pair<SSLContext, X509TrustManager> {
        val ksFile = File.createTempFile("wave53-tls-", ".p12").apply { delete() }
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
                "-ext", "SAN=IP:127.0.0.1,DNS:localhost,DNS:public.example.test"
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

    // ---- 1. P0-1 & Perf-15: Shared PublicUrlValidator, InlineFaviconCache & LinkPreviewCardView ----

    @Test
    fun `P0-1 InlineFaviconCache and LinkPreviewCardView block private, metadata, octal-hex IPv4, suffixes, and downgrade`() {
        val unsafeUrls = listOf(
            "http://172.16.0.1/favicon.ico",
            "http://172.31.255.254/favicon.ico",
            "http://100.64.0.1/favicon.ico",
            "http://100.127.255.254/favicon.ico",
            "http://0.0.0.0/favicon.ico",
            "http://[fe80::1]/favicon.ico",
            "http://[fc00::1]/favicon.ico",
            "http://[fd12:3456::1]/favicon.ico",
            "http://0177.0.0.1/favicon.ico",
            "http://0x7f.0.0.1/favicon.ico",
            "http://0x7f000001/favicon.ico",
            "http://2130706433/favicon.ico",
            "http://127.1/favicon.ico",
            "http://[::ffff:169.254.169.254]/latest/meta-data/",
            "http://localhost/favicon.ico",
            "http://sub.localhost/favicon.ico",
            "http://printer.local/favicon.ico",
            "http://metadata.google.internal/computeMetadata/v1/",
            "http://router.lan/favicon.ico",
            "http://nas.home.arpa/favicon.ico",
            "http://intranet/favicon.ico",
            "https://user@example.com/favicon.ico"
        )
        val publicDns = { _: String -> arrayOf(InetAddress.getByName("93.184.216.34")) }

        for (url in unsafeUrls) {
            assertFalse(
                "InlineFaviconCache.isSafePublicHttpUrl must reject $url",
                InlineFaviconCache.isSafePublicHttpUrl(url, resolveDns = true, dnsLookup = publicDns)
            )
            assertFalse(
                "LinkPreviewCardView.isPreviewableExternalUrl must reject $url",
                isPreviewableExternalUrl(url)
            )
            assertTrue(
                "extractExternalUrls must omit unsafe URL $url",
                extractExternalUrls(url).isEmpty()
            )
        }

        // DNS resolution check rejects domains resolving to local/private/metadata IPs
        for (badIp in listOf("127.0.0.1", "169.254.169.254", "172.16.0.1", "100.64.0.1", "0.0.0.0", "fe80::1", "fc00::1")) {
            assertFalse(
                "DNS resolving to $badIp must be rejected",
                InlineFaviconCache.isSafePublicHttpUrl(
                    "https://evil-rebind.example/favicon.ico",
                    resolveDns = true,
                    dnsLookup = { arrayOf(InetAddress.getByName(badIp)) }
                )
            )
        }

        // Valid public URL succeeds
        assertTrue(
            InlineFaviconCache.isSafePublicHttpUrl(
                "https://example.org/favicon.ico",
                resolveDns = true,
                dnsLookup = publicDns
            )
        )
        assertTrue(isPreviewableExternalUrl("https://example.org/article"))
        assertEquals(listOf("https://example.org/article"), extractExternalUrls("https://example.org/article"))

        // HTTPS -> HTTP downgrade redirect is blocked
        assertTrue(PublicUrlValidator.isHttpsDowngradeRedirect("https://example.org/a", "http://example.org/b"))
        assertNull(
            InlineFaviconCache.resolveSafeRedirectTarget(
                currentUrl = "https://example.org/page",
                locationHeader = "http://example.org/favicon.ico",
                urlValidator = { true }
            )
        )

        // End-to-end MockWebServer check: HTTPS -> HTTP redirect is aborted without hitting HTTP target
        val (sslContext, trustManager) = createSelfSignedHttpsContext()
        val httpsServer = MockWebServer()
        val httpTarget = MockWebServer()
        httpsServer.useHttps(sslContext.socketFactory, false)
        httpsServer.start()
        httpTarget.start()
        try {
            httpsServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", httpTarget.url("/downgraded.ico").toString())
            )
            httpTarget.enqueue(MockResponse().setResponseCode(200).setBody("never"))
            val testClient = OkHttpClient.Builder()
                .followRedirects(false)
                .sslSocketFactory(sslContext.socketFactory, trustManager)
                .hostnameVerifier { _, _ -> true }
                .build()
            val bytes = InlineFaviconCache.fetchBytesWithRedirects(
                startUrl = "https://localhost:${httpsServer.port}/favicon.ico",
                accept = "*/*",
                maxBytes = 1024,
                client = testClient,
                urlValidator = { true }
            )
            assertNull("HTTPS -> HTTP downgrade redirect must return null", bytes)
            assertEquals("HTTP downgrade target must receive zero requests", 0, httpTarget.requestCount)
        } finally {
            runCatching { httpsServer.shutdown() }
            runCatching { httpTarget.shutdown() }
        }

        // Perf-15: InlineFaviconCache shares RokBotApp.instance.okHttpClient's Dispatcher & ConnectionPool
        val app = context as? RokBotApp
        if (app != null) {
            assertSame(app.okHttpClient.dispatcher, InlineFaviconCache.client.dispatcher)
            assertSame(app.okHttpClient.connectionPool, InlineFaviconCache.client.connectionPool)
        }
    }

    // ---- 2. P0-3: CoilImageAuthPolicy blocks unpaired initial hop to metadata/private/loopback ----

    @Test
    fun `P0-3 CoilImageAuthPolicy blocks unpaired initial hop to metadata and private hosts while allowing paired host`() {
        val pairedServer = MockWebServer()
        val rebindServer = MockWebServer()
        pairedServer.start()
        rebindServer.start()
        try {
            val pairedOrigin = pairedServer.url("/").toString().trimEnd('/')
            val rebindHost = "rebind-initial.example.test"
            val customDns = object : Dns {
                override fun lookup(hostname: String): List<InetAddress> {
                    return if (hostname == rebindHost) {
                        listOf(InetAddress.getByName("127.0.0.1"))
                    } else {
                        Dns.SYSTEM.lookup(hostname)
                    }
                }
            }
            val client = CoilImageAuthPolicy.buildImageOkHttpClient(
                baseClient = OkHttpClient.Builder().dns(customDns).build(),
                tokenProvider = { "tok-wave53" },
                allowedOriginsProvider = { listOf(pairedOrigin) }
            )

            // 1. Unpaired initial hop to 169.254.169.254 (and other local/private hosts) is blocked immediately
            val blockedUnpairedUrls = listOf(
                "http://169.254.169.254/latest/meta-data/iam/",
                "http://172.16.0.1/secret.png",
                "http://100.64.0.1/secret.png",
                "http://0.0.0.0:8080/secret.png",
                "http://[fe80::1]/secret.png",
                "http://[fc00::1]/secret.png",
                "http://localhost:${rebindServer.port}/secret.png"
            )
            for (url in blockedUnpairedUrls) {
                try {
                    client.newCall(Request.Builder().url(url).build()).execute().close()
                    fail("Expected unpaired initial hop to $url to be blocked")
                } catch (_: IOException) {
                    // expected
                }
            }
            assertEquals(0, rebindServer.requestCount)

            // 2. Unpaired initial hop to hostname that DNS-resolves to 127.0.0.1 is blocked before sending HTTP bytes
            rebindServer.enqueue(MockResponse().setResponseCode(200).setBody("should-not-arrive"))
            try {
                client.newCall(
                    Request.Builder()
                        .url("http://$rebindHost:${rebindServer.port}/img.png")
                        .build()
                ).execute().close()
                fail("Expected unpaired initial hop resolving to 127.0.0.1 to be blocked")
            } catch (expected: IOException) {
                assertTrue(
                    "Expected resolved local or private block message, got: ${expected.message}",
                    expected.message?.contains("resolved local or private", ignoreCase = true) == true
                )
            }
            assertEquals("Rebound initial server must receive zero HTTP requests", 0, rebindServer.requestCount)

            // 3. Paired host remains cleanly permitted with Authorization attached
            pairedServer.enqueue(MockResponse().setResponseCode(200).setBody("paired-ok"))
            client.newCall(Request.Builder().url("$pairedOrigin/avatar.png").build()).execute().use { resp ->
                assertEquals(200, resp.code)
                assertEquals("paired-ok", resp.body?.string())
            }
            val req = pairedServer.takeRequest()
            assertEquals("Bearer tok-wave53", req.getHeader("Authorization"))
        } finally {
            pairedServer.shutdown()
            rebindServer.shutdown()
        }
    }

    // ---- 3. P0-4: ChatRepository.runLaneSweep skips dead head to deliver next queued item ----

    @Test
    fun `P0-4 runLaneSweep skips permanentFailure and max-attempts heads to deliver second queued item`() = runBlocking {
        val server = MockWebServer()
        val deliveredPrompts = mutableListOf<String>()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val path = request.path.orEmpty()
                val body = request.body.readUtf8()
                return when {
                    path.contains("promptAcceptanceStatus") || path.contains("prompt-status") -> {
                        MockResponse().setResponseCode(200).setBody("""{"accepted":false,"entries":[]}""")
                    }
                    path.contains("sendPrompt") || path.contains("chat") -> {
                        deliveredPrompts.add(body)
                        MockResponse().setResponseCode(200).setBody("""{"ok":true,"accepted":true,"entries":[]}""")
                    }
                    else -> {
                        MockResponse().setResponseCode(200).setBody("""{"ok":true}""")
                    }
                }
            }
        }
        server.start()
        val gw = server.url("/").toString().trimEnd('/')
        seedPairedCredentials(gw, "tok-outbox")

        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java).allowMainThreadQueries().build()
        val api = HostApiService(context, OkHttpClient(), gatewayUrlProvider = { gw }, tokenProvider = { "tok-outbox" })
        val stream = HostEventStream(context, OkHttpClient()) { gw }
        val repo = ChatRepository(context, api, stream, db)

        try {
            val hostId = repo.refreshHostId()
            val deadPerm = OutboxItemEntity(
                id = "ob-dead-perm",
                hostId = hostId,
                agentId = "bot-1",
                clientNonce = "nonce-perm",
                prompt = "dead-perm",
                attachmentPathsJson = "[]",
                attachmentNamesJson = "[]",
                pendingUploadsJson = "[]",
                attempts = 1,
                nextAttemptAt = 0L,
                lastError = "400 Bad Request",
                permanentFailure = true,
                createdAt = 1_000L
            )
            val deadMaxAttempts = OutboxItemEntity(
                id = "ob-dead-max",
                hostId = hostId,
                agentId = "bot-1",
                clientNonce = "nonce-max",
                prompt = "dead-max",
                attachmentPathsJson = "[]",
                attachmentNamesJson = "[]",
                pendingUploadsJson = "[]",
                attempts = 5,
                nextAttemptAt = 0L,
                lastError = "timeout",
                permanentFailure = false,
                createdAt = 2_000L
            )
            val healthyNext = OutboxItemEntity(
                id = "ob-healthy",
                hostId = hostId,
                agentId = "bot-1",
                clientNonce = "nonce-healthy",
                prompt = "second-healthy-message",
                attachmentPathsJson = "[]",
                attachmentNamesJson = "[]",
                pendingUploadsJson = "[]",
                attempts = 0,
                nextAttemptAt = 0L,
                lastError = null,
                permanentFailure = false,
                createdAt = 3_000L
            )
            db.outboxDao().upsertItem(deadPerm)
            db.outboxDao().upsertItem(deadMaxAttempts)
            db.outboxDao().upsertItem(healthyNext)

            repo.runLaneSweep(OutboxLane.TEXT, ignoreBackoff = true)

            val remaining = db.outboxDao().getOutbox(hostId).map { it.id }
            assertFalse("Healthy queued item must be delivered and deleted from outbox", remaining.contains("ob-healthy"))
            assertTrue("Dead permanentFailure item stays in outbox without blocking healthy item", remaining.contains("ob-dead-perm"))
            assertTrue("Max-attempts item stays in outbox without blocking healthy item", remaining.contains("ob-dead-max"))
            assertTrue(
                "Expected healthy prompt to be sent to server, delivered=$deliveredPrompts",
                deliveredPrompts.any { it.contains("second-healthy-message") }
            )
            assertFalse(deliveredPrompts.any { it.contains("dead-perm") || it.contains("dead-max") })
        } finally {
            stream.stop()
            db.close()
            server.shutdown()
        }
    }

    // ---- 4. P1-5 & P1-10: FilePreviewSheet BOM, CSP-Report-Only, and AttachmentRef URI guard ----

    @Test
    fun `P1-5 buildDoubleSandboxedHtml strips leading BOM before doctype and strips CSP-Report-Only`() {
        val htmlWithBom = "\uFEFF<!doctype html><html><head>" +
            "<meta http-equiv=\"Content-Security-Policy-Report-Only\" content=\"default-src *\">" +
            "<meta http-equiv=\"Content-Security-Policy\" content=\"script-src *\">" +
            "<title>BOM</title></head><body><p>Hello</p></body></html>"

        val inner = extractSrcdocInner(buildDoubleSandboxedHtml(htmlWithBom))
        assertFalse("Leading BOM must be stripped", inner.startsWith("\uFEFF"))
        assertTrue("Inner doc must start with <!doctype html> (no quirks-mode <head> before doctype)", inner.startsWith("<!doctype html>"))
        val doctypeIdx = inner.indexOf("<!doctype html>", ignoreCase = true)
        val cspIdx = inner.indexOf(HTML_PREVIEW_STRICT_CSP)
        assertTrue(doctypeIdx >= 0 && cspIdx > doctypeIdx)
        assertFalse("CSP-Report-Only meta must be stripped", inner.contains("Content-Security-Policy-Report-Only", ignoreCase = true))
        assertFalse("Attacker CSP meta must be stripped", inner.contains("script-src *"))

        // Direct stripUnsafeHtmlHeadTags test for Report-Only
        val stripped = stripUnsafeHtmlHeadTags(
            "<head><meta http-equiv=\"content-security-policy-report-only\" content=\"default-src *\"><p>ok</p></head>"
        )
        assertFalse(stripped.contains("content-security-policy-report-only", ignoreCase = true))
        assertTrue(stripped.contains("<p>ok</p>"))
    }

    @Test
    fun `P1-10 downloadAttachmentToCacheWithProgress blocks internal file and FileProvider URIs while permitting local draft cache`() = runBlocking {
        val internalFile = File(context.filesDir, "secret-private-token.txt").apply { writeText("top-secret") }
        val internalCacheSecret = File(context.cacheDir, "rokbot_upload_secret.tmp").apply { writeText("upload-secret") }
        val explicitDraftCache = File(context.cacheDir, "rokbot_markup_999.png").apply { writeText("markup-bytes") }
        val externalDir = File.createTempFile("wave53-ext-", ".dir").apply {
            delete()
            mkdirs()
        }
        val externalFile = File(externalDir, "safe.txt").apply { writeText("external-safe") }

        val server = MockWebServer()
        server.start()
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java).allowMainThreadQueries().build()
        val api = HostApiService(context, OkHttpClient(), gatewayUrlProvider = { server.url("/").toString().trimEnd('/') })
        val stream = HostEventStream(context, OkHttpClient()) { server.url("/").toString().trimEnd('/') }
        val repo = ChatRepository(context, api, stream, db)

        try {
            val pkg = context.packageName
            // 1. Internal file://, internal raw path, and internal FileProvider content:// are blocked
            val blockedPaths = listOf(
                Uri.fromFile(internalFile).toString(),
                internalFile.absolutePath,
                Uri.fromFile(internalCacheSecret).toString(),
                "content://$pkg.fileprovider/cache_root/rokbot_upload_secret.tmp",
                "content://$pkg.rokbot.updateprovider/updates/app.apk"
            )
            for (badPath in blockedPaths) {
                val res = downloadAttachmentToCacheWithProgress(
                    context = context,
                    ref = AttachmentRef(path = badPath, fileName = "secret.txt"),
                    agentId = "bot-1",
                    repository = repo,
                    onProgress = { _, _ -> }
                )
                assertNull("Expected internal attachment path to be blocked: $badPath", res)
            }
            assertEquals("Blocked internal paths must not trigger host requests", 0, server.requestCount)

            // 2. Explicitly created local draft/markup cache file in cacheDir is permitted
            val draftRes = downloadAttachmentToCacheWithProgress(
                context = context,
                ref = AttachmentRef(path = Uri.fromFile(explicitDraftCache).toString(), fileName = "rokbot_markup_999.png"),
                agentId = "bot-1",
                repository = repo,
                onProgress = { _, _ -> }
            )
            assertNotNull("Explicit local draft/markup cache file should be permitted", draftRes)
            assertEquals(explicitDraftCache.canonicalPath, draftRes!!.canonicalPath)

            // 3. Safe external file:// URI is permitted
            val extRes = downloadAttachmentToCacheWithProgress(
                context = context,
                ref = AttachmentRef(path = Uri.fromFile(externalFile).toString(), fileName = "safe.txt"),
                agentId = "bot-1",
                repository = repo,
                onProgress = { _, _ -> }
            )
            assertNotNull("Safe external file should be permitted", extRes)
            assertEquals(externalFile.canonicalPath, extRes!!.canonicalPath)
        } finally {
            stream.stop()
            db.close()
            server.shutdown()
            internalFile.delete()
            internalCacheSecret.delete()
            explicitDraftCache.delete()
            externalDir.deleteRecursively()
        }
    }

    // ---- 5. P1-12 & Perf-14: Lock-screen wake during active call & zero-temp-file unknown-length probe ----

    @Test
    fun `P1-12 MainActivity lock-screen wake remains active while voice call is active`() {
        assertFalse(MainActivity.shouldKeepLockScreenCallWake(hasIncomingCall = false, hasActiveCall = false))
        assertTrue(MainActivity.shouldKeepLockScreenCallWake(hasIncomingCall = true, hasActiveCall = false))
        assertTrue(MainActivity.shouldKeepLockScreenCallWake(hasIncomingCall = false, hasActiveCall = true))
        assertTrue(MainActivity.shouldKeepLockScreenCallWake(hasIncomingCall = true, hasActiveCall = true))
    }

    class Wave53UnknownLengthProvider : ContentProvider() {
        companion object {
            const val AUTHORITY = "dev.rokbot.wave53.unknownlen.provider"
            var payloads: MutableMap<String, ByteArray> = mutableMapOf()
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
            cursor.addRow(arrayOf(uri.lastPathSegment ?: "probe.bin"))
            return cursor
        }

        override fun getType(uri: Uri): String = "application/octet-stream"
        override fun insert(uri: Uri, values: ContentValues?): Uri? = null
        override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0
        override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 0

        override fun openAssetFile(uri: Uri, mode: String): AssetFileDescriptor {
            val name = uri.lastPathSegment ?: throw FileNotFoundException("Not found: $uri")
            val bytes = payloads[name] ?: throw FileNotFoundException("Not found: $uri")
            val backing = File.createTempFile("wave53_src_", ".bin", context!!.cacheDir).apply {
                writeBytes(bytes)
                deleteOnExit()
            }
            val pfd = ParcelFileDescriptor.open(backing, ParcelFileDescriptor.MODE_READ_ONLY)
            return AssetFileDescriptor(pfd, 0L, AssetFileDescriptor.UNKNOWN_LENGTH)
        }

        override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor =
            openAssetFile(uri, mode).parcelFileDescriptor
    }

    @Test
    fun `Perf-14 readBoundedUriByteLength with destFile null measures unknown-length stream without temp file writes`() {
        Robolectric.buildContentProvider(Wave53UnknownLengthProvider::class.java)
            .create(Wave53UnknownLengthProvider.AUTHORITY)
        val payload = "unknown-length-metadata-probe-1234567890".toByteArray(Charsets.UTF_8)
        Wave53UnknownLengthProvider.payloads["probe.bin"] = payload
        val uri = Uri.parse("content://${Wave53UnknownLengthProvider.AUTHORITY}/probe.bin")

        try {
            val beforeFiles = context.cacheDir.list()?.toSet().orEmpty()
            val measured = readBoundedUriByteLength(context, uri, destFile = null)
            assertEquals(payload.size.toLong(), measured)

            val meta = resolveSharedAttachmentMeta(context, uri)
            assertEquals(payload.size.toLong(), meta.size)
            assertEquals("probe.bin", meta.name)

            val afterNewFiles = context.cacheDir.list()?.filter { it !in beforeFiles && it.startsWith("rokbot_share_probe_") }.orEmpty()
            assertTrue("Expected zero rokbot_share_probe_ temp files, found $afterNewFiles", afterNewFiles.isEmpty())
        } finally {
            Wave53UnknownLengthProvider.payloads.clear()
        }
    }
}
