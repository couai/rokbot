package dev.rokbot.app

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
import dev.rokbot.app.data.local.OutboxItemEntity
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.MAX_ATTACHMENT_UPLOAD_BYTES
import dev.rokbot.app.data.repo.OutboxLane
import dev.rokbot.app.data.repo.validateUploadSize
import dev.rokbot.app.ui.chat.AudioBubbleCoordinator
import dev.rokbot.app.ui.chat.HTML_PREVIEW_STRICT_CSP
import dev.rokbot.app.ui.chat.VoiceMemoPlaybackEngine
import dev.rokbot.app.ui.chat.VoiceMemoSource
import dev.rokbot.app.ui.chat.buildDoubleSandboxedHtml
import dev.rokbot.app.ui.chat.buildVoiceMemoKey
import dev.rokbot.app.ui.chat.htmlPreviewDocumentSignature
import dev.rokbot.app.ui.chat.isAllowedHtmlPreviewNavigation
import dev.rokbot.nativeapp.NotificationService
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.VoiceCallService
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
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
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.net.InetAddress
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave52AndroidHardeningTest {

    private lateinit var context: Context

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("rokbot_native", Context.MODE_PRIVATE).edit().clear().commit()
        resetCachedToken()
        AudioBubbleCoordinator.resetForTest()
        AudioBubbleCoordinator.clearEngineHooksForTest()
        VoiceMemoPlaybackEngine.resetForTest()
        VoiceCallService.setActionListener(null)
    }

    @After
    fun tearDown() {
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        Storage.clearCredentials(context)
        resetCachedToken()
        AudioBubbleCoordinator.clearEngineHooksForTest()
        AudioBubbleCoordinator.resetForTest()
        VoiceMemoPlaybackEngine.resetForTest()
        VoiceCallService.setActionListener(null)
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
        deviceId: String = "dev-wave52"
    ) {
        val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
        val fakeCipher = "test-cipher-$token"
        prefs.edit()
            .putString("token", fakeCipher)
            .putString("gatewayUrl", gatewayUrl)
            .putString("deviceId", deviceId)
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

    // ---- 1. P0-2 & P1-11: Late/inert <head> CSP injection, pre-onPageFinished sub-nav, SHA-256 tag ----

    @Test
    fun `P0-2 buildDoubleSandboxedHtml rejects inert template head and late body head and injects CSP before body`() {
        val cases = listOf(
            "<template><head></head></template><script>window.fetch('https://evil.test')</script>",
            "<div>x</div><head></head><script>evil()</script>",
            "<!doctype html><div>x</div><head></head><script>evil()</script>",
            "<!doctype html><html><template><head></head></template><script>evil()</script></html>",
            "<html><style>body{color:red}</style><head></head><body>ok</body></html>",
            "leading text before head<head><title>t</title></head><script>evil()</script>"
        )
        for (html in cases) {
            val inner = extractSrcdocInner(buildDoubleSandboxedHtml(html))
            val cspIdx = inner.indexOf(HTML_PREVIEW_STRICT_CSP)
            assertTrue("Expected strict CSP in inner doc for: $html", cspIdx >= 0)

            val scriptIdx = inner.indexOf("evil()")
            if (scriptIdx >= 0) {
                assertTrue("CSP must precede body <script> for: $html", cspIdx < scriptIdx)
            }
            val divIdx = inner.indexOf("<div>x</div>")
            if (divIdx >= 0) {
                assertTrue("CSP must precede <div> for: $html", cspIdx < divIdx)
            }
            val tplIdx = inner.indexOf("<template>")
            if (tplIdx >= 0) {
                assertTrue("CSP must NOT be injected inside inert <template> for: $html", cspIdx < tplIdx)
            }
            val styleIdx = inner.indexOf("<style>body{color:red}</style>")
            if (styleIdx >= 0) {
                assertTrue("CSP must precede early <style> for: $html", cspIdx < styleIdx)
            }
            val textIdx = inner.indexOf("leading text before head")
            if (textIdx >= 0) {
                assertTrue("CSP must precede leading non-whitespace text for: $html", cspIdx < textIdx)
            }
        }
    }

    @Test
    fun `P1-11 isAllowedHtmlPreviewNavigation blocks pre-finish subframe redirect gesture and signature avoids 32-bit hash collisions`() {
        // Sub-frame navigation (e.g. inline <script>location.href='https://rokbot-preview.local/x'</script> in iframe)
        // must be blocked even before onPageFinished!
        assertFalse(
            isAllowedHtmlPreviewNavigation(
                "https://rokbot-preview.local/x",
                initialLoadFinished = false,
                isForMainFrame = false
            )
        )
        assertFalse(
            isAllowedHtmlPreviewNavigation(
                "https://rokbot-preview.local/",
                initialLoadFinished = false,
                isForMainFrame = false
            )
        )
        // Redirects and user gestures on https://rokbot-preview.local are also blocked pre-onPageFinished
        assertFalse(
            isAllowedHtmlPreviewNavigation(
                "https://rokbot-preview.local/x",
                initialLoadFinished = false,
                isForMainFrame = true,
                isRedirect = true
            )
        )
        assertFalse(
            isAllowedHtmlPreviewNavigation(
                "https://rokbot-preview.local/x",
                initialLoadFinished = false,
                isForMainFrame = true,
                hasGesture = true
            )
        )
        // about:srcdoc and about:blank remain allowed in sub-frame and main-frame
        assertTrue(
            isAllowedHtmlPreviewNavigation(
                "about:srcdoc",
                initialLoadFinished = false,
                isForMainFrame = false
            )
        )
        assertTrue(
            isAllowedHtmlPreviewNavigation(
                "about:blank#top",
                initialLoadFinished = true,
                isForMainFrame = false
            )
        )

        // Strings with identical 32-bit String.hashCode() ("Aa" and "BB") produce distinct SHA-256 signatures
        assertEquals("Aa".hashCode(), "BB".hashCode())
        assertNotEquals(htmlPreviewDocumentSignature("Aa"), htmlPreviewDocumentSignature("BB"))
    }

    // ---- 2. P0-3 & P1-13 & P1-14: runLaneSweep cross-account abort, clearDraft epoch, unknown-length streams ----

    @Test
    fun `P0-3 runLaneSweep aborts cleanly on sessionEpoch or currentHostId switch before dispatching across accounts`() = runBlocking {
        val serverA = MockWebServer()
        val serverB = MockWebServer()
        val serverBHits = AtomicInteger(0)
        val serverAHits = AtomicInteger(0)
        val clearDraftHitsOnB = AtomicInteger(0)

        serverA.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                serverAHits.incrementAndGet()
                return MockResponse().setResponseCode(200).setBody("""{"accepted":false,"entries":[]}""")
            }
        }
        serverB.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                val reqPath = request.path.orEmpty()
                if (reqPath.contains("clearAgentDraft") || (request.method == "DELETE" && reqPath.contains("/draft"))) {
                    clearDraftHitsOnB.incrementAndGet()
                } else if (
                    reqPath.contains("promptAcceptanceStatus") ||
                    reqPath.contains("sendPrompt") ||
                    reqPath.contains("attachments") ||
                    reqPath.contains("messages")
                ) {
                    serverBHits.incrementAndGet()
                }
                return MockResponse().setResponseCode(200).setBody("""{"accepted":true,"entries":[]}""")
            }
        }
        serverA.start()
        serverB.start()

        val gwA = serverA.url("/").toString().trimEnd('/')
        val gwB = serverB.url("/").toString().trimEnd('/')
        seedPairedCredentials(gwA, "tok-a", deviceId = "dev-a")

        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java).allowMainThreadQueries().build()
        val api = HostApiService(context, OkHttpClient())
        val stream = HostEventStream(context, OkHttpClient()) { Storage.getGatewayUrl(context) }
        val repo = ChatRepository(context, api, stream, db)

        try {
            val hostIdA = repo.refreshHostId()
            val itemA = OutboxItemEntity(
                id = "ob-cross-1",
                hostId = hostIdA,
                agentId = "bot-1",
                clientNonce = "nonce-cross-1",
                prompt = "Account A secret",
                attachmentPathsJson = "[]",
                attachmentNamesJson = "[]",
                pendingUploadsJson = "[]",
                attempts = 0,
                nextAttemptAt = 0L,
                lastError = null,
                permanentFailure = false,
                createdAt = 1_000L
            )
            db.outboxDao().upsertItem(itemA)

            // Switch to Account B before sweep / processOutboxItem runs
            seedPairedCredentials(gwB, "tok-b", deviceId = "dev-b")
            repo.onPairingStateChanged()

            // Stale processOutboxItem with itemA (hostIdA != currentHostId) must abort before any network request
            repo.processOutboxItem(itemA)
            assertEquals("Stale processOutboxItem must not hit Account B", 0, serverBHits.get())

            // Re-seed itemA and verify runLaneSweep only queries currentHostId (Account B) and aborts if epoch changes
            val epochField = ChatRepository::class.java.getDeclaredField("sessionEpoch").apply { isAccessible = true }
            val epochLong = epochField.get(repo) as java.util.concurrent.atomic.AtomicLong
            val oldEpoch = epochLong.get()
            repo.processOutboxItem(itemA.copy(hostId = repo.refreshHostId()), expectedEpoch = oldEpoch - 1L)
            assertEquals("Mismatched expectedEpoch must abort processOutboxItem", 0, serverBHits.get())

            // Run lane sweep when Account B has no outbox items -> zero calls to serverB, itemA untouched
            repo.runLaneSweep(OutboxLane.TEXT, ignoreBackoff = true)
            assertEquals(0, serverBHits.get())
            assertEquals(1, db.outboxDao().getOutbox(hostIdA).size)

            // clearDraft captured epoch before scope.launch must not call clearAgentDraft on Account B after switch
            val hostIdB = repo.refreshHostId()
            repo.clearDraft("bot-1", targetHostId = hostIdB, expectedEpoch = oldEpoch - 1L)
            delay(150L)
            assertEquals("Stale clearDraft must not hit Account B", 0, clearDraftHitsOnB.get())
        } finally {
            stream.stop()
            db.close()
            serverA.shutdown()
            serverB.shutdown()
        }
    }

    // ---- 3. P1-14: Unknown-length (-1) ContentProvider streams in ShareTargetActivity & ChatRepository ----

    class UnknownLengthTestProvider : ContentProvider() {
        companion object {
            const val AUTHORITY = "dev.rokbot.wave52.unknownlen.provider"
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
            // Omit OpenableColumns.SIZE completely!
            val cursor = MatrixCursor(arrayOf(OpenableColumns.DISPLAY_NAME))
            val name = uri.lastPathSegment ?: "unknown.bin"
            cursor.addRow(arrayOf(name))
            return cursor
        }

        override fun getType(uri: Uri): String = "application/octet-stream"

        override fun insert(uri: Uri, values: ContentValues?): Uri? = null

        override fun delete(uri: Uri, selection: String?, selectionArgs: Array<out String>?): Int = 0

        override fun update(uri: Uri, values: ContentValues?, selection: String?, selectionArgs: Array<out String>?): Int = 0

        override fun openAssetFile(uri: Uri, mode: String): AssetFileDescriptor {
            val name = uri.lastPathSegment ?: throw FileNotFoundException("Not found: $uri")
            val bytes = payloads[name] ?: throw FileNotFoundException("Not found: $uri")
            val backing = File.createTempFile("wave52_provider_", ".bin", context!!.cacheDir).apply {
                writeBytes(bytes)
                deleteOnExit()
            }
            val pfd = ParcelFileDescriptor.open(backing, ParcelFileDescriptor.MODE_READ_ONLY)
            // Return UNKNOWN_LENGTH (-1) while omitting OpenableColumns.SIZE from query()
            return AssetFileDescriptor(pfd, 0L, AssetFileDescriptor.UNKNOWN_LENGTH)
        }

        override fun openFile(uri: Uri, mode: String): ParcelFileDescriptor {
            return openAssetFile(uri, mode).parcelFileDescriptor
        }
    }

    @Test
    fun `P1-14 unknown-length -1 streams are measured safely and empty 0-byte unknown-length streams are rejected`() = runBlocking {
        Robolectric.buildContentProvider(UnknownLengthTestProvider::class.java)
            .create(UnknownLengthTestProvider.AUTHORITY)

        val nonEmptyBytes = "hello-unknown-length-stream-payload".toByteArray(Charsets.UTF_8)
        UnknownLengthTestProvider.payloads["stream.txt"] = nonEmptyBytes
        UnknownLengthTestProvider.payloads["empty.txt"] = ByteArray(0)

        val validUri = Uri.parse("content://${UnknownLengthTestProvider.AUTHORITY}/stream.txt")
        val emptyUri = Uri.parse("content://${UnknownLengthTestProvider.AUTHORITY}/empty.txt")

        // 1. ShareTargetActivity.resolveSharedAttachmentMeta measures exact non-zero length and 0 for empty
        val validMeta = resolveSharedAttachmentMeta(context, validUri)
        assertEquals(nonEmptyBytes.size.toLong(), validMeta.size)
        assertEquals("stream.txt", validMeta.name)
        validateUploadSize(validMeta.size)

        val emptyMeta = resolveSharedAttachmentMeta(context, emptyUri)
        assertEquals(0L, emptyMeta.size)
        try {
            validateUploadSize(emptyMeta.size)
            fail("Expected 0-byte unknown-length stream to fail validateUploadSize")
        } catch (_: IllegalArgumentException) {
            // expected
        }

        // 2. ChatRepository.uploadUriAttachment uploads unknown-length non-empty stream and rejects empty 0-byte stream
        val server = MockWebServer()
        val uploadedChunkBytes = mutableListOf<ByteArray>()
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                uploadedChunkBytes.add(request.body.readByteArray())
                return MockResponse()
                    .setResponseCode(200)
                    .addHeader("Content-Type", "application/json")
                    .setBody("""{"ok":true,"committedPath":"/uploads/stream.txt"}""")
            }
        }
        server.start()
        val baseUrl = server.url("/").toString().trimEnd('/')
        seedPairedCredentials(baseUrl, "tok-upload")
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java).allowMainThreadQueries().build()
        val api = HostApiService(context, OkHttpClient(), gatewayUrlProvider = { baseUrl }, tokenProvider = { "tok-upload" })
        val stream = HostEventStream(context, OkHttpClient()) { baseUrl }
        val repo = ChatRepository(context, api, stream, db)

        try {
            val (committedPath, name, size) = repo.uploadUriAttachment("bot-1", validUri) {}
            assertEquals("/uploads/stream.txt", committedPath)
            assertEquals("stream.txt", name)
            assertEquals(nonEmptyBytes.size.toLong(), size)
            assertEquals(nonEmptyBytes.toList(), uploadedChunkBytes.flatMap { it.toList() })

            val reqCountBeforeEmpty = server.requestCount
            try {
                repo.uploadUriAttachment("bot-1", emptyUri) {}
                fail("Expected 0-byte unknown-length stream to be rejected before upload")
            } catch (_: IllegalArgumentException) {
                // expected
            }
            assertEquals("Zero-byte unknown-length stream must not hit server", reqCountBeforeEmpty, server.requestCount)

            // Verify zero leftover staged temp files in cacheDir
            val leftovers = context.cacheDir.listFiles { _, fn ->
                fn.startsWith("rokbot_upload_") || fn.startsWith("rokbot_share_probe_")
            }.orEmpty()
            assertTrue("Expected temp probe/upload files to be cleaned up, found: ${leftovers.map { it.name }}", leftovers.isEmpty())
        } finally {
            UnknownLengthTestProvider.payloads.clear()
            stream.stop()
            db.close()
            server.shutdown()
        }
    }

    // ---- 4. P0-5: Resolved socket IP check against DNS rebinding / wildcard DNS ----

    @Test
    fun `P0-5 resolved socket IP check blocks DNS-rebound 127_0_0_1 RFC1918 and 169_254_169_254 while keeping localhost multi-port`() {
        val publicInitial = "https://cdn.example.com/avatar.png"

        // Direct unit check on isAllowedResolvedRedirectSocket with literal InetAddresses
        val blockedIps = listOf(
            "127.0.0.1",
            "10.0.0.1",
            "172.16.0.1",
            "192.168.1.1",
            "100.64.0.1",
            "169.254.169.254",
            "0.0.0.0",
            "::1",
            "fe80::1",
            "fc00::1"
        )
        for (ip in blockedIps) {
            val addr = InetAddress.getByName(ip)
            assertFalse(
                "Expected resolved socket $ip to be blocked on cross-origin redirect from public URL",
                CoilImageAuthPolicy.isAllowedResolvedRedirectSocket(
                    targetUrl = "https://rebind.example.com/steal",
                    socketAddress = addr,
                    initialUrl = publicInitial
                ) { false }
            )
        }

        // http://localhost multi-port redirect remains allowed
        assertTrue(
            CoilImageAuthPolicy.isAllowedResolvedRedirectSocket(
                targetUrl = "http://localhost:51002/cdn.png",
                socketAddress = InetAddress.getByName("127.0.0.1"),
                initialUrl = "http://localhost:51001/start"
            ) { false }
        )

        // End-to-end OkHttp MockWebServer test with custom Dns resolving rebind.example.com -> 127.0.0.1
        val originServer = MockWebServer()
        val localSecretServer = MockWebServer()
        originServer.start()
        localSecretServer.start()
        try {
            val publicOriginHost = "public.example.test"
            val rebindHost = "rebind.example.test"
            val customDns = object : Dns {
                override fun lookup(hostname: String): List<InetAddress> {
                    return when (hostname) {
                        publicOriginHost, rebindHost -> listOf(InetAddress.getByName("127.0.0.1"))
                        else -> Dns.SYSTEM.lookup(hostname)
                    }
                }
            }
            val baseClient = OkHttpClient.Builder().dns(customDns).build()
            val client = CoilImageAuthPolicy.buildOriginScopedClient(
                baseClient = baseClient,
                allowedOrigins = listOf(
                    "http://$publicOriginHost:${originServer.port}",
                    "http://localhost:${originServer.port}"
                )
            )

            // 1. Public origin redirects to rebind.example.test (which DNS-resolves to 127.0.0.1)
            originServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", "http://$rebindHost:${localSecretServer.port}/metadata")
            )

            try {
                client.newCall(
                    Request.Builder()
                        .url("http://$publicOriginHost:${originServer.port}/avatar")
                        .build()
                ).execute().close()
                fail("Expected DNS-rebound cross-origin redirect to 127.0.0.1 socket to be blocked")
            } catch (expected: IOException) {
                assertTrue(
                    "Expected resolved local/private block message, got: ${expected.message}",
                    expected.message?.contains("resolved local or private", ignoreCase = true) == true
                )
            }
            assertEquals("Rebound local server must receive zero HTTP requests", 0, localSecretServer.requestCount)

            // 2. http://localhost multi-port redirect succeeds end-to-end
            originServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", "http://localhost:${localSecretServer.port}/ok")
            )
            localSecretServer.enqueue(MockResponse().setResponseCode(200).setBody("ok"))
            client.newCall(
                Request.Builder()
                    .url("http://localhost:${originServer.port}/start")
                    .build()
            ).execute().use { resp ->
                assertEquals(200, resp.code)
                assertEquals("ok", resp.body?.string())
            }
            assertEquals(1, localSecretServer.requestCount)
        } finally {
            originServer.shutdown()
            localSecretServer.shutdown()
        }
    }

    // ---- 5. P1-12: VoiceMemoPlaybackEngine preserves scrubbed positionMs during synthesis ----

    @Test
    fun `P1-12 VoiceMemoPlaybackEngine preserves scrubbed positionMs while synthesizing`() {
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java).allowMainThreadQueries().build()
        val api = HostApiService(context, OkHttpClient())
        val stream = HostEventStream(context, OkHttpClient()) { null }
        val repo = ChatRepository(context, api, stream, db)

        try {
            val synthRef = AttachmentRef(
                kind = "audio",
                fileName = "voice-synth.mp3",
                transcript = "Synthesizing audio memo",
                durationMs = 10_000L,
                audioStatus = "synthesizing"
            )
            val memoKey = buildVoiceMemoKey("bot-1", synthRef, "Synthesizing audio memo", 10_000L, entryId = "e-synth-1")
            val source = VoiceMemoSource(
                memoKey = memoKey,
                agentId = "bot-1",
                entryId = "e-synth-1",
                ref = synthRef,
                isUser = false,
                transcript = "Synthesizing audio memo",
                estimatedFallbackMs = 10_000L,
                isZh = false,
                repository = repo
            )

            // Scrubbing to 60% while synthesizing must keep positionMs at 6000ms instead of resetting to 0ms
            VoiceMemoPlaybackEngine.seekToFraction(context, source, fraction = 0.6f, startPlayback = true)
            val st1 = VoiceMemoPlaybackEngine.state.value
            assertEquals(memoKey, st1.activeKey)
            assertTrue(st1.waitingForSynthesis)
            assertEquals(6_000L, st1.positionMs)
            assertEquals(10_000L, st1.durationMs)

            // Scrubbing again while already active & waiting must update cleanly without snapping to 0ms
            VoiceMemoPlaybackEngine.seekToFraction(context, source, fraction = 0.35f, startPlayback = false)
            val st2 = VoiceMemoPlaybackEngine.state.value
            assertEquals(3_500L, st2.positionMs)
            assertTrue(st2.waitingForSynthesis)

            // Switching to a DIFFERENT memo via togglePlay must NOT inherit the first memo's scrubbed position
            val otherRef = AttachmentRef(
                kind = "audio",
                fileName = "voice-other.mp3",
                transcript = "Other memo",
                durationMs = 8_000L,
                audioStatus = "synthesizing"
            )
            val otherKey = buildVoiceMemoKey("bot-1", otherRef, "Other memo", 8_000L, entryId = "e-synth-2")
            val otherSource = source.copy(
                memoKey = otherKey,
                entryId = "e-synth-2",
                ref = otherRef,
                transcript = "Other memo",
                estimatedFallbackMs = 8_000L
            )
            VoiceMemoPlaybackEngine.togglePlay(context, otherSource)
            assertEquals(otherKey, VoiceMemoPlaybackEngine.state.value.activeKey)
            assertEquals(0L, VoiceMemoPlaybackEngine.state.value.positionMs)
        } finally {
            stream.stop()
            db.close()
        }
    }

    // ---- 6. Perf-15: VoiceCallService avoids rebuilding notification channels & avatar every update ----

    @Test
    fun `Perf-15 VoiceCallService creates channels once and caches bot avatar IconCompat across status updates`() {
        val svcController = Robolectric.buildService(VoiceCallService::class.java).create()
        val svc = svcController.get()

        val startIntent = Intent(context, VoiceCallService::class.java).apply {
            action = VoiceCallService.ACTION_START
            putExtra("agentId", "bot-1")
            putExtra("agentName", "Nova")
            putExtra("startedAtMs", 1_700_000_000_000L)
        }
        svc.onStartCommand(startIntent, 0, 1)
        assertEquals(1, svc.channelEnsureCountForTest)
        assertEquals(1, svc.avatarRenderCountForTest)

        // Multiple status/caption updates for the same (agentId, agentName) must NOT re-run createChannels or re-render avatar
        for (i in 1..5) {
            val updateIntent = Intent(context, VoiceCallService::class.java).apply {
                action = VoiceCallService.ACTION_UPDATE
                putExtra("agentId", "bot-1")
                putExtra("agentName", "Nova")
                putExtra("statusText", "Speaking $i")
                putExtra("caption", "Caption chunk $i")
                putExtra("muted", i % 2 == 0)
            }
            svc.onStartCommand(updateIntent, 0, i + 1)
        }
        assertEquals(1, svc.channelEnsureCountForTest)
        assertEquals(1, svc.avatarRenderCountForTest)

        // Changing agentName invalidates cached avatar and renders once for the new key
        val renamedIntent = Intent(context, VoiceCallService::class.java).apply {
            action = VoiceCallService.ACTION_UPDATE
            putExtra("agentId", "bot-1")
            putExtra("agentName", "Nova Pro")
            putExtra("statusText", "Renamed")
        }
        svc.onStartCommand(renamedIntent, 0, 10)
        assertEquals(1, svc.channelEnsureCountForTest)
        assertEquals(2, svc.avatarRenderCountForTest)

        // Calling NotificationService.createChannels repeatedly with unchanged prefs is safe & idempotent
        NotificationService.createChannels(context)
        NotificationService.createChannels(context)
    }
}
