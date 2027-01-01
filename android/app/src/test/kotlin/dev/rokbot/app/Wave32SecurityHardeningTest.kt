package dev.rokbot.app

import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.IOException

class Wave32SecurityHardeningTest {

    @Test
    fun `sameOrigin matches scheme host and effective default ports`() {
        assertTrue(CoilImageAuthPolicy.sameOrigin("https://hub.rokbot.dev/a.png", "https://hub.rokbot.dev"))
        assertTrue(CoilImageAuthPolicy.sameOrigin("https://HUB.ROKBOT.DEV:443/a.png", "https://hub.rokbot.dev/"))
        assertTrue(CoilImageAuthPolicy.sameOrigin("http://hub.rokbot.dev:80/a.png", "http://hub.rokbot.dev/b.png"))
        assertTrue(CoilImageAuthPolicy.sameOrigin("http://127.0.0.1:18990/a.png", "http://127.0.0.1:18990"))

        assertFalse(CoilImageAuthPolicy.sameOrigin("http://hub.rokbot.dev/a.png", "https://hub.rokbot.dev/"))
        assertFalse(CoilImageAuthPolicy.sameOrigin("https://hub.rokbot.dev:8443/a.png", "https://hub.rokbot.dev/"))
        assertFalse(CoilImageAuthPolicy.sameOrigin("http://127.0.0.1:18991/a.png", "http://127.0.0.1:18990"))
        assertFalse(CoilImageAuthPolicy.sameOrigin("https://evil.example/a.png", "https://hub.rokbot.dev/"))
        assertFalse(CoilImageAuthPolicy.sameOrigin("https://hub.rokbot.dev@evil.example/a.png", "https://hub.rokbot.dev/"))
        assertFalse(CoilImageAuthPolicy.sameOrigin("file:///etc/passwd", "https://hub.rokbot.dev/"))
        assertFalse(CoilImageAuthPolicy.sameOrigin(null, "https://hub.rokbot.dev/"))
    }

    @Test
    fun `coil auth client attaches bearer only to paired origin and strips on cross-origin redirect`() {
        val pairedServer = MockWebServer()
        val externalServer = MockWebServer()
        val secondLocalPortServer = MockWebServer()
        pairedServer.start()
        externalServer.start()
        secondLocalPortServer.start()
        try {
            val pairedOrigin = pairedServer.url("/").toString().trimEnd('/')
            val client = CoilImageAuthPolicy.buildImageOkHttpClient(
                baseClient = OkHttpClient(),
                tokenProvider = { "secret-coil-token" },
                allowedOriginsProvider = { listOf(pairedOrigin) }
            )

            // 1. Direct paired request -> Authorization attached
            pairedServer.enqueue(MockResponse().setResponseCode(200).setBody("ok-paired"))
            client.newCall(Request.Builder().url(pairedServer.url("/avatar.png")).build()).execute().use { resp ->
                assertEquals(200, resp.code)
            }
            val pairedReq = pairedServer.takeRequest()
            assertEquals("Bearer secret-coil-token", pairedReq.getHeader("Authorization"))

            // 2. Direct unpaired loopback request -> blocked on initial hop before sending Authorization
            externalServer.enqueue(MockResponse().setResponseCode(200).setBody("ok-ext"))
            try {
                client.newCall(
                    Request.Builder()
                        .url(externalServer.url("/external.png"))
                        .header("Authorization", "Bearer stale-token")
                        .build()
                ).execute().close()
                fail("Expected unpaired loopback initial hop to be blocked")
            } catch (_: IOException) {
                // expected
            }
            assertEquals("Blocked initial hop must never reach externalServer", 0, externalServer.requestCount)

            // 3. Cross-origin redirect from paired origin to external host -> Authorization stripped on hop 2
            pairedServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", externalServer.url("/leaked.png").toString())
            )
            externalServer.enqueue(MockResponse().setResponseCode(200).setBody("redirected-ext"))
            client.newCall(Request.Builder().url(pairedServer.url("/redir-ext")).build()).execute().use { resp ->
                assertEquals(200, resp.code)
            }
            assertEquals("Bearer secret-coil-token", pairedServer.takeRequest().getHeader("Authorization"))
            val redirExtReq = externalServer.takeRequest()
            assertNull(
                "Cross-origin redirect must never leak Authorization",
                redirExtReq.getHeader("Authorization")
            )

            // 4. Same-host different-port redirect -> Authorization stripped on hop 2
            pairedServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", secondLocalPortServer.url("/other-port.png").toString())
            )
            secondLocalPortServer.enqueue(MockResponse().setResponseCode(200).setBody("other-port"))
            client.newCall(Request.Builder().url(pairedServer.url("/redir-port")).build()).execute().use { resp ->
                assertEquals(200, resp.code)
            }
            assertEquals("Bearer secret-coil-token", pairedServer.takeRequest().getHeader("Authorization"))
            val redirPortReq = secondLocalPortServer.takeRequest()
            assertNull(
                "Different-port redirect must never receive Authorization",
                redirPortReq.getHeader("Authorization")
            )

            // 5. Same-origin redirect -> Authorization attached on both hops
            pairedServer.enqueue(
                MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", pairedServer.url("/final.png").toString())
            )
            pairedServer.enqueue(MockResponse().setResponseCode(200).setBody("ok-same-origin"))
            client.newCall(Request.Builder().url(pairedServer.url("/redir-same")).build()).execute().use { resp ->
                assertEquals(200, resp.code)
            }
            assertEquals("Bearer secret-coil-token", pairedServer.takeRequest().getHeader("Authorization"))
            assertEquals("Bearer secret-coil-token", pairedServer.takeRequest().getHeader("Authorization"))
        } finally {
            pairedServer.shutdown()
            externalServer.shutdown()
            secondLocalPortServer.shutdown()
        }
    }
}
