package dev.rokbot.app

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.StreamRequestSpec
import dev.rokbot.app.data.remote.buildAuthenticatedStreamHeaders
import dev.rokbot.nativeapp.Storage
import dev.rokbot.nativeapp.TailcatManager
import kotlinx.coroutines.runBlocking
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import java.io.File

@RunWith(RobolectricTestRunner::class)
class Wave36OriginAuthTest {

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
        directFallbackUrl: String? = null,
        tailcatLink: String? = null,
        tailcatEnabled: Boolean = false
    ) {
        val prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE)
        val fakeCipher = "test-cipher-$token"
        prefs.edit()
            .putString("token", fakeCipher)
            .putString("gatewayUrl", gatewayUrl)
            .putString("deviceId", "dev-wave36")
            .putBoolean("tailcatEnabled", tailcatEnabled)
            .putBoolean("preferTailcat", tailcatEnabled)
            .apply {
                if (directFallbackUrl != null) putString("reportedGatewayUrl", directFallbackUrl) else remove("reportedGatewayUrl")
                if (tailcatLink != null) putString("tailcatLink", tailcatLink) else remove("tailcatLink")
            }
            .commit()
        val cipherField = Storage::class.java.getDeclaredField("sCachedTokenCiphertext").apply { isAccessible = true }
        val plainField = Storage::class.java.getDeclaredField("sCachedTokenPlaintext").apply { isAccessible = true }
        cipherField.set(null, fakeCipher)
        plainField.set(null, token)
    }

    @Test
    fun `buildAuthenticatedStreamHeaders attaches bearer only for exact origin and rejects prefix, port, scheme, and userInfo spoofing`() {
        val token = "host-secret-token"
        val allowed = listOf("https://host.example.com", "http://10.0.0.5:3000")

        // Exact same-origin URLs (including case normalization and default port)
        assertEquals(
            mapOf("Authorization" to "Bearer $token"),
            buildAuthenticatedStreamHeaders("https://host.example.com/local/audio/speech/1", token, allowed)
        )
        assertEquals(
            mapOf("Authorization" to "Bearer $token"),
            buildAuthenticatedStreamHeaders("HTTPS://HOST.EXAMPLE.COM:443/local/attachments/stream?x=1", token, allowed)
        )
        assertEquals(
            mapOf("Authorization" to "Bearer $token"),
            buildAuthenticatedStreamHeaders("http://10.0.0.5:3000/local/stream", token, allowed)
        )

        // Prefix-spoofed domains
        assertEquals(
            emptyMap<String, String>(),
            buildAuthenticatedStreamHeaders("https://host.example.com.attacker.com/x", token, allowed)
        )
        // UserInfo spoofing
        assertEquals(
            emptyMap<String, String>(),
            buildAuthenticatedStreamHeaders("https://host.example.com@attacker.com/x", token, allowed)
        )
        assertEquals(
            emptyMap<String, String>(),
            buildAuthenticatedStreamHeaders("https://user:pass@host.example.com/x", token, allowed)
        )
        assertEquals(
            emptyMap<String, String>(),
            buildAuthenticatedStreamHeaders("https://@host.example.com/x", token, allowed)
        )
        assertEquals(
            emptyMap<String, String>(),
            buildAuthenticatedStreamHeaders("https://host.example.com%40attacker.com/x", token, allowed)
        )
        // Port-prefix spoofing
        assertEquals(
            emptyMap<String, String>(),
            buildAuthenticatedStreamHeaders("http://10.0.0.5:30000/x", token, allowed)
        )
        // Scheme downgrade
        assertEquals(
            emptyMap<String, String>(),
            buildAuthenticatedStreamHeaders("http://host.example.com/x", token, allowed)
        )
        // Non-HTTP(S) schemes & blank token
        assertEquals(
            emptyMap<String, String>(),
            buildAuthenticatedStreamHeaders("file:///etc/passwd", token, allowed)
        )
        assertEquals(
            emptyMap<String, String>(),
            buildAuthenticatedStreamHeaders("https://host.example.com/x", "   ", allowed)
        )
    }

    @Test
    fun `attachmentStreamSpec rejects prefix-spoofed, userInfo, and port-spoofed HTTP URLs`() = runBlocking {
        val token = "tok-attachment-secret"
        val httpsApi = HostApiService(
            context = context,
            okHttpClient = OkHttpClient(),
            gatewayUrlProvider = { "https://host.example.com" },
            tokenProvider = { token }
        )

        val valid = httpsApi.attachmentStreamSpec("main", "https://host.example.com:443/local/attachments/stream?a=1")
        assertEquals(mapOf("Authorization" to "Bearer $token"), valid?.headers)

        val domainSpoof = httpsApi.attachmentStreamSpec("main", "https://host.example.com.attacker.com/x")
        assertEquals(emptyMap<String, String>(), domainSpoof?.headers)

        val userInfoSpoof = httpsApi.attachmentStreamSpec("main", "https://host.example.com@attacker.com/x")
        assertNull(userInfoSpoof)

        val embeddedUserInfo = httpsApi.attachmentStreamSpec("main", "https://user@host.example.com/x")
        assertNull(embeddedUserInfo)

        val schemeDowngrade = httpsApi.attachmentStreamSpec("main", "http://host.example.com/x")
        assertEquals(emptyMap<String, String>(), schemeDowngrade?.headers)

        val portApi = HostApiService(
            context = context,
            okHttpClient = OkHttpClient(),
            gatewayUrlProvider = { "http://10.0.0.5:3000" },
            tokenProvider = { token }
        )
        val exactPort = portApi.attachmentStreamSpec("main", "http://10.0.0.5:3000/local/attachments/stream?a=1")
        assertEquals(mapOf("Authorization" to "Bearer $token"), exactPort?.headers)

        val portPrefixSpoof = portApi.attachmentStreamSpec("main", "http://10.0.0.5:30000/x")
        assertNull(portPrefixSpoof)
    }

    @Test
    fun `attachmentStreamSpec authorizes both primaryBase and fallbackBase origins while rejecting spoofed variants`() = runBlocking {
        val token = "tok-dual-origin"
        val tailcatLoopback = "http://127.0.0.1:18990"
        val directFallback = "https://direct.example.com"
        val api = HostApiService(
            context = context,
            okHttpClient = OkHttpClient(),
            tokenProvider = { token },
            transferGatewayUrlsProvider = { directFallback to tailcatLoopback }
        )
        val (primary, fallback) = api.resolveTransferGatewayUrls()
        assertEquals(directFallback, primary)
        assertEquals(tailcatLoopback, fallback)

        val primarySpec = api.attachmentStreamSpec("main", "$directFallback/local/attachments/stream?a=1")
        assertEquals(mapOf("Authorization" to "Bearer $token"), primarySpec?.headers)

        val fallbackSpec = api.attachmentStreamSpec("main", "$tailcatLoopback/local/attachments/stream?a=1")
        assertEquals(mapOf("Authorization" to "Bearer $token"), fallbackSpec?.headers)

        val spoofDirect = api.attachmentStreamSpec("main", "https://direct.example.com.attacker.com/x")
        assertEquals(emptyMap<String, String>(), spoofDirect?.headers)

        val spoofUserInfo = api.attachmentStreamSpec("main", "https://direct.example.com@attacker.com/x")
        assertNull(spoofUserInfo)

        val spoofPort = api.attachmentStreamSpec("main", "http://127.0.0.1:18999/x")
        assertNull(spoofPort)
    }

    @Test
    fun `resolveAuthenticatedStreamSpec enforces exact origin and Tailcat loopback policy`() = runBlocking {
        val token = "tok-stream-secret"
        val api = HostApiService(
            context = context,
            okHttpClient = OkHttpClient(),
            gatewayUrlProvider = { "https://host.example.com" },
            tokenProvider = { token }
        )

        val relSlash = api.resolveAuthenticatedStreamSpec("/local/audio/speech/stream?ticket=1")
        assertEquals("https://host.example.com/local/audio/speech/stream?ticket=1", relSlash?.url)
        assertEquals(mapOf("Authorization" to "Bearer $token"), relSlash?.headers)

        val relNoSlash = api.resolveAuthenticatedStreamSpec("local/audio/speech/stream?ticket=2")
        assertEquals("https://host.example.com/local/audio/speech/stream?ticket=2", relNoSlash?.url)
        assertEquals(mapOf("Authorization" to "Bearer $token"), relNoSlash?.headers)

        val sameOriginExplicitPort = api.resolveAuthenticatedStreamSpec("https://HOST.EXAMPLE.COM:443/local/audio/speech/stream")
        assertEquals(mapOf("Authorization" to "Bearer $token"), sameOriginExplicitPort?.headers)

        val domainSpoof = api.resolveAuthenticatedStreamSpec("https://host.example.com.attacker.com/local/audio/speech/stream")
        assertEquals(emptyMap<String, String>(), domainSpoof?.headers)

        val userInfoSpoof = api.resolveAuthenticatedStreamSpec("https://host.example.com@attacker.com/local/audio/speech/stream")
        assertEquals(emptyMap<String, String>(), userInfoSpoof?.headers)

        val schemeDowngrade = api.resolveAuthenticatedStreamSpec("http://host.example.com/local/audio/speech/stream")
        assertEquals(emptyMap<String, String>(), schemeDowngrade?.headers)

        val portApi = HostApiService(
            context = context,
            okHttpClient = OkHttpClient(),
            gatewayUrlProvider = { "http://10.0.0.5:3000" },
            tokenProvider = { token }
        )
        assertEquals(
            emptyMap<String, String>(),
            portApi.resolveAuthenticatedStreamSpec("http://10.0.0.5:30000/local/audio/speech/stream")?.headers
        )

        // Paired Tailcat loopback policy
        seedPairedCredentials(
            gatewayUrl = "https://paired.example.com",
            token = token,
            tailcatLink = "tailcat://connect/tc" + "e".repeat(42) + "?port=8000",
            tailcatEnabled = true
        )
        TailcatManager.get().rememberLoopbackPort(18995)
        val pairedApi = HostApiService(context = context, okHttpClient = OkHttpClient())

        val knownTailcat = pairedApi.resolveAuthenticatedStreamSpec("http://127.0.0.1:18995/local/audio/speech/stream")
        assertEquals(mapOf("Authorization" to "Bearer $token"), knownTailcat?.headers)

        val unknownTailcat = pairedApi.resolveAuthenticatedStreamSpec("http://127.0.0.1:18996/local/audio/speech/stream")
        assertEquals(emptyMap<String, String>(), unknownTailcat?.headers)

        val userInfoTailcat = pairedApi.resolveAuthenticatedStreamSpec("http://user@127.0.0.1:18995/local/audio/speech/stream")
        assertEquals(emptyMap<String, String>(), userInfoTailcat?.headers)
    }

    @Test
    fun `downloadStreamToFile strips Authorization on cross-origin redirect and userInfo URL`() = runBlocking {
        val pairedServer = MockWebServer()
        val attackerServer = MockWebServer()
        pairedServer.start()
        attackerServer.start()
        val dest = File.createTempFile("wave36-dl-", ".bin", context.cacheDir)
        try {
            val pairedBase = pairedServer.url("/").toString().trimEnd('/')
            val api = HostApiService(
                context = context,
                okHttpClient = OkHttpClient(),
                gatewayUrlProvider = { pairedBase },
                tokenProvider = { "tok-download-secret" }
            )

            // 1. Cross-origin 302 redirect -> Authorization must NOT reach attackerServer
            pairedServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", attackerServer.url("/steal").toString())
            )
            attackerServer.enqueue(MockResponse().setResponseCode(200).setBody("payload"))

            val okRedirect = api.downloadStreamToFile(
                StreamRequestSpec(
                    url = pairedServer.url("/local/attachments/stream?a=1").toString(),
                    headers = mapOf("Authorization" to "Bearer tok-download-secret")
                ),
                dest
            )
            assertTrue(okRedirect)
            assertEquals("Bearer tok-download-secret", pairedServer.takeRequest().getHeader("Authorization"))
            assertNull(
                "Cross-origin redirect must not receive Authorization",
                attackerServer.takeRequest().getHeader("Authorization")
            )

            // 2. Same-origin 302 redirect -> Authorization preserved
            pairedServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", pairedServer.url("/local/attachments/final").toString())
            )
            pairedServer.enqueue(MockResponse().setResponseCode(200).setBody("same-origin-ok"))
            val okSame = api.downloadStreamToFile(
                StreamRequestSpec(
                    url = pairedServer.url("/local/attachments/start").toString(),
                    headers = mapOf("Authorization" to "Bearer tok-download-secret")
                ),
                dest
            )
            assertTrue(okSame)
            assertEquals("Bearer tok-download-secret", pairedServer.takeRequest().getHeader("Authorization"))
            assertEquals("Bearer tok-download-secret", pairedServer.takeRequest().getHeader("Authorization"))

            // 3. URL containing userInfo -> unpaired and targeting loopback, blocked before leaking Authorization
            val countBeforeUserInfo = attackerServer.requestCount
            attackerServer.enqueue(MockResponse().setResponseCode(200).setBody("userinfo-test"))
            val userInfoUrl = "http://trusted@127.0.0.1:${attackerServer.port}/leak"
            val okUserInfo = api.downloadStreamToFile(
                StreamRequestSpec(
                    url = userInfoUrl,
                    headers = mapOf("Authorization" to "Bearer tok-download-secret")
                ),
                dest
            )
            assertFalse(
                "Unpaired userInfo URL targeting loopback must be blocked",
                okUserInfo
            )
            assertEquals(
                "Blocked userInfo loopback URL must not send any request",
                countBeforeUserInfo,
                attackerServer.requestCount
            )
        } finally {
            dest.delete()
            pairedServer.shutdown()
            attackerServer.shutdown()
        }
    }
}
