package dev.rokbot.app

import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.room.Room
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.local.ColdStartRosterCache
import dev.rokbot.app.data.local.ColdStartRosterSnapshot
import dev.rokbot.app.data.local.HostKeyHelper
import dev.rokbot.app.data.local.LocalCacheDb
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.HostSettings
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventStream
import dev.rokbot.app.data.remote.StreamConnectionState
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.isSafeExternalAttachmentUri
import dev.rokbot.app.ui.chat.HTML_PREVIEW_MAX_BYTES
import dev.rokbot.app.ui.chat.VoiceCallSessionController
import dev.rokbot.app.ui.chat.buildDoubleSandboxedHtml
import dev.rokbot.app.ui.chat.decodeHtmlEntities
import dev.rokbot.app.ui.chat.stripUnsafeHtmlHeadTags
import dev.rokbot.nativeapp.AppContextHolder
import dev.rokbot.nativeapp.PushManager
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.VoiceCallService
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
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
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.Shadows
import org.robolectric.annotation.Config
import java.io.File
import java.io.IOException
import java.util.concurrent.atomic.AtomicInteger

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Wave51AndroidHardeningTest {

    private lateinit var context: Context

    @Before
    fun setUp() {
        context = ApplicationProvider.getApplicationContext()
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("rokbot_native", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("rokbot_saved_accounts", Context.MODE_PRIVATE).edit().clear().commit()
        context.getSharedPreferences("rokbot_connection_history", Context.MODE_PRIVATE).edit().clear().commit()
        resetCachedToken()
        VoiceCallService.setActionListener(null)
    }

    @After
    fun tearDown() {
        runCatching { (context as? RokBotApp)?.eventStream?.stop() }
        Storage.clearCredentials(context)
        resetCachedToken()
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
        deviceId: String = "dev-wave51",
        userId: String? = null
    ) {
        val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
        val fakeCipher = "test-cipher-$token"
        prefs.edit().apply {
            putString("token", fakeCipher)
            putString("gatewayUrl", gatewayUrl)
            putString("deviceId", deviceId)
            if (userId != null) putString("accountUserId", userId) else remove("accountUserId")
        }.commit()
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

    // ---- 1. P0-1: Linear-time HTML sanitizer, abrupt comments, entity-decoded CSP, clean UTF-8 trim ----

    @Test
    fun `P0-1 linear-time HTML sanitizer resists ReDoS on unclosed tags and handles abrupt comments and entity-encoded CSP`() {
        // 1. Adversarial unclosed '<' + 'a'*40 and large repeated unclosed '<a ' must finish instantaneously
        val redos40 = "<" + "a".repeat(40)
        val redosLarge = ("<" + "a".repeat(40) + " ").repeat(400)
        val startNs = System.nanoTime()
        val out40 = stripUnsafeHtmlHeadTags(redos40)
        val outLarge = buildDoubleSandboxedHtml(redosLarge)
        val elapsedMs = (System.nanoTime() - startNs) / 1_000_000L
        assertEquals(redos40, out40)
        assertTrue(outLarge.contains("srcdoc="))
        assertTrue("Expected linear-time execution (< 500ms), took ${elapsedMs}ms", elapsedMs < 500L)

        // 2. HTML5 abrupt-closing comments <!--> and <!---> must NOT swallow following <base> or CSP <meta>
        val abruptHtml = """
            <!doctype html>
            <html>
            <head>
              <!--><base href="https://evil-abrupt-1.example/">
              <!---><meta http-equiv="Content-Security-Policy" content="default-src *">
              <meta http-equiv="&#67;ontent&#x2d;Security&#45;Policy" content="script-src * 'unsafe-eval'">
              <meta http-equiv="content&hyphen;security&hyphen;policy" content="connect-src *">
              <meta http-equiv="&#x63ontent-security-policy" content="img-src *">
            </head>
            <body><p>Safe</p></body>
            </html>
        """.trimIndent()
        val decodedInner = extractSrcdocInner(buildDoubleSandboxedHtml(abruptHtml))
        assertFalse("Abrupt comment <!--> must not shield <base>", decodedInner.contains("evil-abrupt-1.example"))
        assertFalse("Abrupt comment <!---> must not shield CSP meta", decodedInner.contains("default-src *"))
        assertFalse("Numeric entity CSP must be stripped", decodedInner.contains("script-src * 'unsafe-eval'"))
        assertFalse("Named entity CSP must be stripped", decodedInner.contains("connect-src *"))
        assertFalse("Semicolon-optional hex entity CSP must be stripped", decodedInner.contains("img-src *"))
        assertTrue(decodedInner.contains("<!-->"))
        assertTrue(decodedInner.contains("<!--->"))
        assertTrue(decodedInner.contains("<p>Safe</p>"))

        // Sanity check on entity decoder directly
        assertEquals("Content-Security-Policy", decodeHtmlEntities("&#67;ontent&#x2d;Security&hyphen;Policy"))

        // 3. Truncation at HTML_PREVIEW_MAX_BYTES must trim incomplete trailing multi-byte UTF-8 cleanly (no U+FFFD)
        val filler = "a".repeat(HTML_PREVIEW_MAX_BYTES - 1)
        val utf8BoundaryInput = "$filler\u4E2D" // 3-byte UTF-8 char straddling the 2MB limit
        val truncatedInner = extractSrcdocInner(buildDoubleSandboxedHtml(utf8BoundaryInput))
        assertFalse("UTF-8 truncation must not produce U+FFFD replacement char", truncatedInner.contains('\uFFFD'))
    }

    // ---- 2. P0-2: ShareTarget & ChatRepository URI sandbox exfiltration & size checks ----

    @Test
    fun `P0-2 ShareTarget and ChatRepository reject internal file URIs, app FileProvider URIs, and empty uploads`() = runBlocking {
        val internalCacheFile = File(context.cacheDir, "secret-cache.txt").apply { writeText("secret") }
        val internalFilesFile = File(context.filesDir, "secret-files.txt").apply { writeText("secret") }
        val internalCodeCacheFile = File(context.codeCacheDir, "secret-cc.txt").apply { writeText("secret") }
        val internalDataDirFile = File(context.dataDir, "shared_prefs/secret.xml").apply {
            parentFile?.mkdirs()
            writeText("secret")
        }
        val externalDir = File.createTempFile("wave51-ext-", ".dir").apply {
            delete()
            mkdirs()
        }
        val externalEmptyFile = File(externalDir, "empty.txt").apply { writeText("") }
        val externalValidFile = File(externalDir, "ok.txt").apply { writeText("hello") }

        val server = MockWebServer()
        server.start()
        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java).allowMainThreadQueries().build()
        val api = HostApiService(context, OkHttpClient())
        val stream = HostEventStream(context, OkHttpClient()) { server.url("/").toString().trimEnd('/') }
        val repo = ChatRepository(context, api, stream, db)

        try {
            val pkg = context.packageName
            val blockedUris = listOf(
                Uri.fromFile(internalCacheFile),
                Uri.fromFile(internalFilesFile),
                Uri.fromFile(internalCodeCacheFile),
                Uri.fromFile(internalDataDirFile),
                Uri.parse("file://${context.filesDir.absolutePath}/../cache/secret-cache.txt"),
                Uri.parse("content://$pkg.fileprovider/cache_root/secret-cache.txt"),
                Uri.parse("content://$pkg.rokbot.updateprovider/updates/app.apk"),
                Uri.parse("content://dev.rokbot.app.fileprovider/shared_media/x.png"),
                Uri.parse("content://dev.rokbot.app.rokbot.updateprovider/updates/app.apk")
            )
            val safeExternalUri = Uri.fromFile(externalValidFile)
            val safeMediaUri = Uri.parse("content://media/external/images/media/42")

            blockedUris.forEach { uri ->
                assertFalse("Expected URI to be rejected: $uri", isSafeExternalAttachmentUri(context, uri))
            }
            assertTrue(isSafeExternalAttachmentUri(context, safeExternalUri))
            assertTrue(isSafeExternalAttachmentUri(context, safeMediaUri))

            // ShareTargetActivity.extractSafeSharedPayload drops all blocked URIs and keeps safe ones
            val shareIntent = Intent(Intent.ACTION_SEND_MULTIPLE).apply {
                putParcelableArrayListExtra(
                    Intent.EXTRA_STREAM,
                    ArrayList(blockedUris + safeExternalUri + safeMediaUri)
                )
            }
            val payload = extractSafeSharedPayload(context, shareIntent)
            assertEquals(listOf(safeExternalUri, safeMediaUri), payload.uris)

            // ChatRepository.uploadUriAttachment rejects blocked URIs and empty 0-byte files BEFORE network IO
            for (uri in blockedUris) {
                try {
                    repo.uploadUriAttachment("agent-1", uri) {}
                    fail("Expected SecurityException for $uri")
                } catch (_: SecurityException) {
                    // expected
                }
            }
            try {
                repo.uploadUriAttachment("agent-1", Uri.fromFile(externalEmptyFile)) {}
                fail("Expected IllegalArgumentException for 0-byte attachment")
            } catch (_: IllegalArgumentException) {
                // expected
            }
            assertEquals("No HTTP chunk uploads should start for rejected URIs or 0-byte files", 0, server.requestCount)
        } finally {
            stream.stop()
            db.close()
            server.shutdown()
            internalCacheFile.delete()
            internalFilesFile.delete()
            internalCodeCacheFile.delete()
            internalDataDirFile.delete()
            externalDir.deleteRecursively()
        }
    }

    // ---- 3. P0-4: HostEventStream stale 401 race & background loop guard ----

    @Test
    fun `P0-4 HostEventStream guards stale 401 races, clears origins on reset, and avoids background calls`() = runBlocking {
        val server = MockWebServer()
        val requestCount = AtomicInteger(0)
        server.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                requestCount.incrementAndGet()
                return MockResponse().setResponseCode(200).setBody("")
            }
        }
        server.start()
        val gateway = server.url("/").toString().trimEnd('/')

        // Part A: Background loop guard when setForeground(false) runs while resolveGatewayUrl is in-flight
        val resolveEntered = CompletableDeferred<Unit>()
        val releaseResolve = CompletableDeferred<Unit>()
        seedPairedCredentials(gateway, "tok-bg")
        val stream = HostEventStream(context, OkHttpClient()) { _ ->
            if (!resolveEntered.isCompleted) resolveEntered.complete(Unit)
            releaseResolve.await()
            gateway
        }
        try {
            stream.setForeground(true)
            stream.start()
            withTimeout(3_000L) { resolveEntered.await() }
            stream.setForeground(false)
            releaseResolve.complete(Unit)
            delay(200L)
            assertEquals("Must not execute HTTP call after going background mid-resolve", 0, requestCount.get())
            assertEquals(StreamConnectionState.PAUSED_BACKGROUND, stream.connectionState.value)

            // Part B: Stale 401 race check via onUnauthorizedResponse
            val onUnauthMethod = HostEventStream::class.java.getDeclaredMethod(
                "onUnauthorizedResponse",
                String::class.java,
                java.lang.Long::class.java
            ).apply { isAccessible = true }
            val authGenField = HostEventStream::class.java.getDeclaredField("authGeneration").apply { isAccessible = true }
            val gen0 = authGenField.getLong(stream)

            // Stale token ("old-tok") while current token is "tok-bg" -> must NOT trigger authExpired
            onUnauthMethod.invoke(stream, "old-tok", gen0)
            assertFalse("Stale token 401 must be ignored", stream.isAuthExpiredPaused())

            // Matching token + matching generation -> triggers authExpired
            onUnauthMethod.invoke(stream, "tok-bg", gen0)
            assertTrue("Matching token 401 must trigger authExpired", stream.isAuthExpiredPaused())

            // Re-pairing with the SAME token ("tok-bg") + resetSession() clears authExpiredState cleanly
            stream.resetSession()
            assertFalse("resetSession must clear authExpiredState even with same token", stream.isAuthExpiredPaused())

            // Stale generation (gen0) with same token ("tok-bg") arriving after resetSession() -> must be ignored!
            onUnauthMethod.invoke(stream, "tok-bg", gen0)
            assertFalse("Pre-reset 401 with same token must be ignored via authGeneration", stream.isAuthExpiredPaused())

            // Part C: Unpaired allowedOriginsProvider never falls back to stale lastEventsGatewayOrigin
            val lastOriginField = HostEventStream::class.java.getDeclaredField("lastEventsGatewayOrigin").apply { isAccessible = true }
            lastOriginField.set(stream, "https://stale.rokbot.dev")
            Storage.clearCredentials(context)
            resetCachedToken()
            assertFalse(
                "sseClient must not authorize stale origin when unpaired",
                CoilImageAuthPolicy.isAllowedAuthUrl(
                    "https://stale.rokbot.dev/events",
                    CoilImageAuthPolicy.pairedAllowedOrigins(context)
                )
            )
            stream.resetSession()
            assertNull(lastOriginField.get(stream))
        } finally {
            if (!releaseResolve.isCompleted) releaseResolve.complete(Unit)
            stream.stop()
            server.shutdown()
        }
    }

    // ---- 4. P1-5: warmupColdStartIo epoch protection & sendMessage cross-account guard ----

    @Test
    fun `P1-5 warmupColdStartIo respects mutation epochs and sendMessage isolates cross-account drafts and transcripts`() = runBlocking {
        val serverA = MockWebServer()
        val serverB = MockWebServer()
        val clearDraftHitsOnB = AtomicInteger(0)
        val promptArrived1 = CompletableDeferred<Unit>()
        val promptArrived2 = CompletableDeferred<Unit>()
        val promptGate = CompletableDeferred<Unit>()
        val promptGate2 = CompletableDeferred<Unit>()
        val promptCall = AtomicInteger(0)
        serverA.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path == "/api/sendPrompt") {
                    val callNum = promptCall.incrementAndGet()
                    if (callNum == 1) {
                        if (!promptArrived1.isCompleted) promptArrived1.complete(Unit)
                        runBlocking { withTimeout(5_000L) { promptGate.await() } }
                        return MockResponse().setResponseCode(400).setBody("""{"error":"boom"}""")
                    } else {
                        if (!promptArrived2.isCompleted) promptArrived2.complete(Unit)
                        runBlocking { withTimeout(5_000L) { promptGate2.await() } }
                        return MockResponse().setResponseCode(200).setBody("""{"entries":[]}""")
                    }
                }
                return MockResponse().setResponseCode(404)
            }
        }
        serverB.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse {
                if (request.path?.contains("clearAgentDraft") == true) {
                    clearDraftHitsOnB.incrementAndGet()
                }
                return MockResponse().setResponseCode(200).setBody("""{}""")
            }
        }
        serverA.start()
        serverB.start()
        val gwA = serverA.url("/").toString().trimEnd('/')
        val gwB = serverB.url("/").toString().trimEnd('/')

        val db = Room.inMemoryDatabaseBuilder(context, LocalCacheDb::class.java).allowMainThreadQueries().build()
        val api = HostApiService(context, OkHttpClient())
        val stream = HostEventStream(context, OkHttpClient()) { Storage.getGatewayUrl(context) }
        val hostIdA = HostKeyHelper.hostId(gwA, "dev-a", "")
        var repo: ChatRepository? = null

        try {
            // Seed cold roster with mainAgentId & stale savedAt (> 7d) + custom hostSettings
            seedPairedCredentials(gwA, "tok-a", deviceId = "dev-a")
            ColdStartRosterCache.writeSync(
                context,
                ColdStartRosterSnapshot(
                    hostId = hostIdA,
                    agents = listOf(AgentSummary(id = "bot-main", name = "Main Bot", isMain = true)),
                    hostSettings = HostSettings(streamingReplies = false, mainAgentId = "bot-main"),
                    savedAt = System.currentTimeMillis() - (10L * 24L * 3600L * 1000L)
                )
            )
            val createdRepo = ChatRepository(context, api, stream, db)
            repo = createdRepo

            // Immediately mutate streamingReplies & savedAccounts before cold IO finishes
            createdRepo.setStreamingReplies(true)
            createdRepo.refreshSavedAccounts()
            val earlyAccountsEpoch = ChatRepository::class.java.getDeclaredField("accountsMutationEpoch")
                .apply { isAccessible = true }.get(createdRepo) as java.util.concurrent.atomic.AtomicLong
            val earlySettingsEpoch = ChatRepository::class.java.getDeclaredField("settingsMutationEpoch")
                .apply { isAccessible = true }.get(createdRepo) as java.util.concurrent.atomic.AtomicLong
            assertTrue(earlyAccountsEpoch.get() >= 1L)
            assertTrue(earlySettingsEpoch.get() >= 1L)

            withTimeout(5_000L) {
                createdRepo.homeState.first { it.agents.any { a -> a.id == "bot-main" } }
            }
            // mainAgentId must be populated from coldRoster, while early streamingReplies=true must NOT be clobbered!
            assertEquals("bot-main", createdRepo.homeState.value.mainAgentId)
            assertTrue(
                "Late warmupColdStartIo must not clobber early setStreamingReplies(true)",
                createdRepo.homeState.value.hostSettings.streamingReplies
            )

            // Part B: Detached sendMessage across account switch must NOT clear Account B's draft,
            // call Account B's /clearAgentDraft, or corrupt Account B's chat transcript.
            // 1) Failure path (HTTP 500 on Account A after switching to Account B)
            val sendFailDeferred = async(Dispatchers.IO) {
                createdRepo.sendMessage(
                    agentId = "bot-shared",
                    promptText = "msg from A fail",
                    attachments = emptyList()
                )
            }
            // 2) Success path (HTTP 200 on Account A after switching to Account B)
            createdRepo.saveDraft("bot-shared", "Account A draft", null, null, emptyList())
            val sendOkDeferred = async(Dispatchers.IO) {
                createdRepo.sendMessage(
                    agentId = "bot-shared",
                    promptText = "msg from A ok",
                    attachments = emptyList()
                )
            }
            withTimeout(5_000L) {
                promptArrived1.await()
                promptArrived2.await()
            }

            // Switch to Account B while A's /prompt calls are still in flight
            seedPairedCredentials(gwB, "tok-b", deviceId = "dev-b")
            createdRepo.onPairingStateChanged()
            val currentHostB = createdRepo.refreshHostId()
            createdRepo.saveDraft("bot-shared", "Account B draft", null, null, emptyList())
            val scopedKeyA = HostKeyHelper.scopedKey(hostIdA, "bot-shared")
            val scopedKeyB = HostKeyHelper.scopedKey(currentHostB, "bot-shared")
            assertNotNull(db.draftDao().getDraft(scopedKeyB))

            val activeAgentField = ChatRepository::class.java.getDeclaredField("activeAgentId").apply { isAccessible = true }
            activeAgentField.set(createdRepo, "bot-shared")

            promptGate.complete(Unit)
            promptGate2.complete(Unit)
            withTimeout(5_000L) {
                sendFailDeferred.await()
                sendOkDeferred.await()
            }
            delay(150L)

            // Account A's draft was cleared for hostIdA, while Account B's draft & transcript remain untouched
            assertNull("Account A's draft should be cleared for hostIdA", db.draftDao().getDraft(scopedKeyA))
            assertEquals("Account B draft", db.draftDao().getDraft(scopedKeyB)?.text)
            assertEquals("Account A's clearDraft must not hit Account B's server", 0, clearDraftHitsOnB.get())
            assertTrue(
                "Account A's failed send must not inject local-failed bubble into Account B's chat",
                createdRepo.chatState.value.entries.none { it.localStatus == "failed" && it.content == "msg from A fail" }
            )
        } finally {
            if (!promptGate.isCompleted) promptGate.complete(Unit)
            if (!promptGate2.isCompleted) promptGate2.complete(Unit)
            ColdStartRosterCache.clear(context, hostIdA)
            repo?.closeAndAwait() ?: stream.stopAndAwait()
            db.close()
            serverA.shutdown()
            serverB.shutdown()
        }
    }

    // ---- 5. P1-8: RokBotApp 0.0.0.0 / RFC1918 / CGNAT / ULA / octal-hex-int IPv4 redirect block ----

    @Test
    fun `P1-8 CoilImageAuthPolicy blocks 0_0_0_0, integer-octal-hex IPv4, and public-to-private redirects`() {
        // Any-local & non-decimal IPv4 literals
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("0.0.0.0"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("0"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("::"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("[0:0:0:0:0:0:0:0]"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("::ffff:0.0.0.0"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("0177.0.0.1"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("0x7f000001"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("2130706433"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("0251.0376.0251.0376"))
        assertTrue(CoilImageAuthPolicy.isRestrictedLocalOrMetadataHost("2852039166"))

        // RFC1918, CGNAT, ULA
        assertTrue(CoilImageAuthPolicy.isPrivateNetworkHost("10.0.0.1"))
        assertTrue(CoilImageAuthPolicy.isPrivateNetworkHost("012.0.0.1"))
        assertTrue(CoilImageAuthPolicy.isPrivateNetworkHost("0x0a000001"))
        assertTrue(CoilImageAuthPolicy.isPrivateNetworkHost("172.16.0.1"))
        assertTrue(CoilImageAuthPolicy.isPrivateNetworkHost("172.31.255.254"))
        assertTrue(CoilImageAuthPolicy.isPrivateNetworkHost("192.168.1.1"))
        assertTrue(CoilImageAuthPolicy.isPrivateNetworkHost("100.64.0.1"))
        assertTrue(CoilImageAuthPolicy.isPrivateNetworkHost("100.127.255.254"))
        assertTrue(CoilImageAuthPolicy.isPrivateNetworkHost("fc00::1"))
        assertTrue(CoilImageAuthPolicy.isPrivateNetworkHost("[fd12:3456::1]"))
        assertTrue(CoilImageAuthPolicy.isPrivateNetworkHost("::ffff:192.168.1.1"))

        assertFalse(CoilImageAuthPolicy.isPrivateNetworkHost("172.32.0.1"))
        assertFalse(CoilImageAuthPolicy.isPrivateNetworkHost("100.128.0.1"))
        assertFalse(CoilImageAuthPolicy.isPrivateNetworkHost("8.8.8.8"))

        // Cross-origin redirects from public initial URLs to RFC1918 / CGNAT / ULA / 0.0.0.0 are blocked
        val publicInit = "https://cdn.example.com/avatar.png"
        val blockedTargets = listOf(
            "http://0.0.0.0:8080/x",
            "http://[::]:8080/x",
            "http://10.0.0.1/admin",
            "http://172.16.5.4/admin",
            "http://192.168.1.1/admin",
            "http://100.64.0.1/admin",
            "http://[fd00::1]/admin"
        )
        for (target in blockedTargets) {
            val host = java.net.URI.create(target).host
            assertFalse(
                "Expected redirect from public URL to $target to be blocked",
                CoilImageAuthPolicy.isAllowedLocalRedirectTarget(target, host, publicInit) { false }
            )
        }

        // End-to-end OkHttp MockWebServer redirect block to 0.0.0.0 and 192.168.1.1
        val origin = MockWebServer()
        origin.start()
        try {
            val base = origin.url("/").toString().trimEnd('/')
            val client = CoilImageAuthPolicy.buildOriginScopedClient(
                baseClient = OkHttpClient(),
                allowedOrigins = listOf(base)
            )
            origin.enqueue(MockResponse().setResponseCode(302).addHeader("Location", "http://0.0.0.0:8080/steal"))
            try {
                client.newCall(Request.Builder().url("$base/r1").build()).execute().close()
                fail("Expected redirect to 0.0.0.0 to be blocked")
            } catch (_: IOException) {
                // expected
            }
            origin.enqueue(MockResponse().setResponseCode(302).addHeader("Location", "http://192.168.1.1/steal"))
            try {
                client.newCall(Request.Builder().url("$base/r2").build()).execute().close()
                fail("Expected redirect to 192.168.1.1 to be blocked")
            } catch (_: IOException) {
                // expected
            }
        } finally {
            origin.shutdown()
        }
    }

    // ---- 6. P1-11, P1-13, P1-15, Perf-4 ----

    @Test
    fun `P1-11 saveDualPathCredentials clears stale reportedGatewayUrl when httpGatewayUrl is absent`() {
        val providerName = "AndroidKeyStore"
        val installed = installTestAndroidKeyStoreProvider()
        try {
            val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
            prefs.edit().putString("reportedGatewayUrl", "http://192.168.1.50:8080").commit()

            Storage.saveDualPathCredentials(
                context,
                "tok-tailcat-only",
                "",
                "tailcat://peer-123",
                "dev-tc",
                null,
                true
            )
            assertNull(
                "Stale reportedGatewayUrl must be removed when !hasHttp",
                Storage.getReportedGatewayUrl(context)
            )
            assertEquals("tailcat://peer-123", Storage.getGatewayUrl(context))
        } finally {
            if (installed) {
                java.security.Security.removeProvider(providerName)
            }
        }
    }

    private fun installTestAndroidKeyStoreProvider(): Boolean {
        if (java.security.Security.getProvider("AndroidKeyStore") != null) return false
        val sharedKey = javax.crypto.KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
        val provider = object : java.security.Provider("AndroidKeyStore", 1.0, "Test KeyStore") {
            init {
                put("KeyStore.AndroidKeyStore", TestAndroidKeyStoreSpi::class.java.name)
                put("KeyGenerator.AES", TestAesKeyGeneratorSpi::class.java.name)
            }
        }
        TestAndroidKeyStoreSpi.sharedKey = sharedKey
        TestAesKeyGeneratorSpi.sharedKey = sharedKey
        java.security.Security.insertProviderAt(provider, 1)
        return true
    }

    class TestAndroidKeyStoreSpi : java.security.KeyStoreSpi() {
        companion object {
            @Volatile var sharedKey: javax.crypto.SecretKey? = null
        }
        override fun engineGetKey(alias: String?, password: CharArray?): java.security.Key? = sharedKey
        override fun engineGetEntry(
            alias: String?,
            protParam: java.security.KeyStore.ProtectionParameter?
        ): java.security.KeyStore.Entry = java.security.KeyStore.SecretKeyEntry(sharedKey!!)
        override fun engineEntryInstanceOf(
            alias: String?,
            entryClass: Class<out java.security.KeyStore.Entry>
        ): Boolean = entryClass.isAssignableFrom(java.security.KeyStore.SecretKeyEntry::class.java)
        override fun engineGetCertificateChain(alias: String?): Array<java.security.cert.Certificate>? = null
        override fun engineGetCertificate(alias: String?): java.security.cert.Certificate? = null
        override fun engineGetCreationDate(alias: String?): java.util.Date? = java.util.Date()
        override fun engineSetKeyEntry(alias: String?, key: java.security.Key?, password: CharArray?, chain: Array<out java.security.cert.Certificate>?) {}
        override fun engineSetKeyEntry(alias: String?, key: ByteArray?, chain: Array<out java.security.cert.Certificate>?) {}
        override fun engineSetCertificateEntry(alias: String?, cert: java.security.cert.Certificate?) {}
        override fun engineDeleteEntry(alias: String?) {}
        override fun engineAliases(): java.util.Enumeration<String> = java.util.Collections.enumeration(listOf("rokbot_cred_key_v1"))
        override fun engineContainsAlias(alias: String?): Boolean = true
        override fun engineSize(): Int = 1
        override fun engineIsKeyEntry(alias: String?): Boolean = true
        override fun engineIsCertificateEntry(alias: String?): Boolean = false
        override fun engineGetCertificateAlias(cert: java.security.cert.Certificate?): String? = null
        override fun engineStore(stream: java.io.OutputStream?, password: CharArray?) {}
        override fun engineLoad(stream: java.io.InputStream?, password: CharArray?) {}
    }

    class TestAesKeyGeneratorSpi : javax.crypto.KeyGeneratorSpi() {
        companion object {
            @Volatile var sharedKey: javax.crypto.SecretKey? = null
        }
        override fun engineInit(random: java.security.SecureRandom?) {}
        override fun engineInit(params: java.security.spec.AlgorithmParameterSpec?, random: java.security.SecureRandom?) {}
        override fun engineInit(keysize: Int, random: java.security.SecureRandom?) {}
        override fun engineGenerateKey(): javax.crypto.SecretKey = sharedKey!!
    }

    @Test
    fun `P1-13 AppContextHolder normalizeDeepLink preserves safe query params and VoiceCallSessionController updates gateway`() {
        assertEquals(
            "rokbot-local://agent/nova?voice=1&incomingCallId=call-1&callAction=accept",
            AppContextHolder.normalizeDeepLink(
                "rokbot-local://agent/nova?voice=1&incomingCallId=call-1&callAction=accept&token=secret"
            )
        )
        assertEquals(
            "rokbot-local://agent/agent-sec-1?voice=1&from=widget",
            AppContextHolder.normalizeDeepLink("rokbot://app/v1/chat?id=agent-sec-1&voice=1&from=widget")
        )
        assertEquals(
            "agent.v2:main",
            AppContextHolder.parseAgentId(Uri.parse("rokbot://agent/agent.v2:main?voice=1"))
        )

        val controller = VoiceCallSessionController()
        val bot = AgentSummary(id = "nova", name = "Nova")
        controller.startOrExpandCall(bot, listOf(bot), gateway = null, callId = "c-1", incomingCallId = "c-1")
        assertNull(controller.gatewayUrl)
        controller.updateGatewayUrl("http://127.0.0.1:49152")
        assertEquals("http://127.0.0.1:49152", controller.gatewayUrl)
        // Re-expanding with null must not wipe the resolved gatewayUrl
        controller.startOrExpandCall(bot, listOf(bot), gateway = null, callId = "c-1")
        assertEquals("http://127.0.0.1:49152", controller.gatewayUrl)
    }

    @Test
    fun `P1-15 and Perf-4 VoiceCallService stops on mute without listener and PushManager uses BuildConfig VERSION_NAME`() {
        val svcController = Robolectric.buildService(VoiceCallService::class.java).create()
        val svc = svcController.get()
        VoiceCallService.setActionListener(null)
        val muteIntent = Intent(context, VoiceCallService::class.java).setAction(VoiceCallService.ACTION_TOGGLE_MUTE)
        svc.onStartCommand(muteIntent, 0, 1)
        assertTrue(
            "VoiceCallService must stopSelf on ACTION_TOGGLE_MUTE when actionListener == null",
            Shadows.shadowOf(svc).isStoppedBySelf
        )

        val server = MockWebServer()
        server.enqueue(MockResponse().setResponseCode(200).setBody("""{"ok":true}"""))
        server.start()
        try {
            seedPairedCredentials(server.url("/").toString().trimEnd('/'), "tok-push")
            PushManager.getInstance(context).syncDevice(true, false)
            val req = server.takeRequest()
            val body = req.body.readUtf8()
            assertTrue(
                "Expected PushManager.syncDevice to report BuildConfig.VERSION_NAME (${BuildConfig.VERSION_NAME}), got: $body",
                body.contains("\"appVersion\":\"${BuildConfig.VERSION_NAME}\"")
            )
        } finally {
            server.shutdown()
        }
    }
}
