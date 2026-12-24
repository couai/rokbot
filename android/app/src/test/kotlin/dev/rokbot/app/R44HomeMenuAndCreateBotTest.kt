package dev.rokbot.app

import android.content.Context
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.remote.HostApiService
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.ui.home.isMainBot
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class R44HomeMenuAndCreateBotTest {

    private val json = HostEventDecoder.json

    @Test
    fun `createAgent always sends string title and description for legacy Host`() = runTest {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        val server = MockWebServer()
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            val api = HostApiService(
                context = ctx,
                okHttpClient = OkHttpClient(),
                gatewayUrlProvider = { baseUrl },
                tokenProvider = { "test-token" }
            )
            server.enqueue(
                MockResponse().setResponseCode(200).setBody(
                    """{"agent":{"id":"bot-test","name":"test","title":"","description":""}}"""
                )
            )
            val res = api.createAgent(
                name = "test",
                title = null,
                description = null,
                avatarShape = "blob",
                avatarColor = "blue",
                avatarStyle = "orb"
            )
            assertEquals("bot-test", res.agent.id)

            val req = server.takeRequest()
            assertEquals("/api/createAgent", req.path)
            val body = json.parseToJsonElement(req.body.readUtf8()).jsonObject
            assertEquals("test", body["name"]?.jsonPrimitive?.content)
            assertEquals("", body["title"]?.jsonPrimitive?.content)
            assertEquals("", body["description"]?.jsonPrimitive?.content)
            assertTrue(body["title"]?.jsonPrimitive?.isString == true)
            assertTrue(body["description"]?.jsonPrimitive?.isString == true)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `setMainAgentId uses PUT main-agent and falls back to setHostSettings on 404`() = runTest {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        val server = MockWebServer()
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            val api = HostApiService(
                context = ctx,
                okHttpClient = OkHttpClient(),
                gatewayUrlProvider = { baseUrl },
                tokenProvider = { "test-token" }
            )

            // 1. Primary endpoint works
            server.enqueue(
                MockResponse().setResponseCode(200).setBody("""{"ok":true,"mainAgentId":"bot-2"}""")
            )
            assertEquals("bot-2", api.setMainAgentId("bot-2"))
            val primaryReq = server.takeRequest()
            assertEquals("PUT", primaryReq.method)
            assertEquals("/local/main-agent", primaryReq.path)

            // 2. Legacy Host returns 404 -> falls back to setHostSettings RPC
            server.enqueue(MockResponse().setResponseCode(404).setBody("""{"error":"not found"}"""))
            server.enqueue(
                MockResponse().setResponseCode(200).setBody("""{"mainAgentId":"bot-3"}""")
            )
            assertEquals("bot-3", api.setMainAgentId("bot-3"))
            val firstReq = server.takeRequest()
            assertEquals("PUT", firstReq.method)
            assertEquals("/local/main-agent", firstReq.path)
            val fallbackReq = server.takeRequest()
            assertEquals("/api/setHostSettings", fallbackReq.path)
            val fallbackBody = json.parseToJsonElement(fallbackReq.body.readUtf8()).jsonObject
            assertEquals("bot-3", fallbackBody["mainAgentId"]?.jsonPrimitive?.content)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `explicit mainAgentId overrides stale isMain and system origin flags`() {
        val legacyMain = AgentSummary(id = "main", origin = "system", isMain = true)
        val newMain = AgentSummary(id = "bot-2", origin = "user", isMain = false)
        assertTrue(isMainBot(newMain, mainAgentId = "bot-2"))
        assertFalse(isMainBot(legacyMain, mainAgentId = "bot-2"))
        assertTrue(isMainBot(legacyMain, mainAgentId = null))
    }

    @Test
    fun `boolean agent RPCs send both legacy and modern keys`() = runTest {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        val server = MockWebServer()
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            val api = HostApiService(
                context = ctx,
                okHttpClient = OkHttpClient(),
                gatewayUrlProvider = { baseUrl },
                tokenProvider = { "test-token" }
            )

            server.enqueue(MockResponse().setResponseCode(200).setBody("null"))
            api.setAgentHiddenFromSidebar("bot-1", false)
            val hideReq = server.takeRequest()
            assertEquals("/api/setAgentHiddenFromSidebar", hideReq.path)
            val hideBody = json.parseToJsonElement(hideReq.body.readUtf8()).jsonObject
            assertEquals("false", hideBody["isHidden"]?.jsonPrimitive?.content)
            assertEquals("false", hideBody["hidden"]?.jsonPrimitive?.content)

            server.enqueue(MockResponse().setResponseCode(200).setBody("null"))
            api.setAgentUnread("bot-1", true)
            val unreadReq = server.takeRequest()
            assertEquals("/api/setAgentUnread", unreadReq.path)
            val unreadBody = json.parseToJsonElement(unreadReq.body.readUtf8()).jsonObject
            assertEquals("true", unreadBody["isUnread"]?.jsonPrimitive?.content)
            assertEquals("true", unreadBody["unread"]?.jsonPrimitive?.content)

            server.enqueue(MockResponse().setResponseCode(200).setBody("null"))
            api.setAgentNotifyOnUpdates("bot-1", false)
            val notifyReq = server.takeRequest()
            assertEquals("/api/setAgentNotifyOnUpdates", notifyReq.path)
            val notifyBody = json.parseToJsonElement(notifyReq.body.readUtf8()).jsonObject
            assertEquals("false", notifyBody["isEnabled"]?.jsonPrimitive?.content)
            assertEquals("false", notifyBody["enabled"]?.jsonPrimitive?.content)
        } finally {
            server.shutdown()
        }
    }

    @Test
    fun `deleteAgents parses legacy transcript stats, null, and refusedAgentIds`() = runTest {
        val ctx = ApplicationProvider.getApplicationContext<Context>()
        val server = MockWebServer()
        server.start()
        try {
            val baseUrl = server.url("/").toString().trimEnd('/')
            val api = HostApiService(
                context = ctx,
                okHttpClient = OkHttpClient(),
                gatewayUrlProvider = { baseUrl },
                tokenProvider = { "test-token" }
            )

            server.enqueue(
                MockResponse().setResponseCode(200).setBody("""{"transcript":[],"stats":{"deletedActive":1}}""")
            )
            val legacyRes = api.deleteAgents(listOf("bot-1"))
            assertTrue(legacyRes.ok)
            assertTrue(legacyRes.refusedAgentIds.isEmpty())
            assertTrue(legacyRes.failedAgentIds.isEmpty())

            server.enqueue(MockResponse().setResponseCode(200).setBody("null"))
            val nullRes = api.deleteAgents(listOf("bot-2"))
            assertTrue(nullRes.ok)

            server.enqueue(
                MockResponse().setResponseCode(200).setBody("""{"transcript":[],"refusedAgentIds":["bot-3"]}""")
            )
            val refusedRes = api.deleteAgents(listOf("bot-3"))
            assertEquals(listOf("bot-3"), refusedRes.refusedAgentIds)
        } finally {
            server.shutdown()
        }
    }
}
