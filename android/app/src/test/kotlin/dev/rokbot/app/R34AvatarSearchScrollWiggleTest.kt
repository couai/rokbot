package dev.rokbot.app

import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.remote.HostEvent
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.data.remote.SseFrame
import dev.rokbot.app.data.repo.HomeGroupKey
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.chat.JumpFabScrollSample
import dev.rokbot.app.ui.chat.computeJumpFabScrollDownState
import dev.rokbot.app.ui.components.resolveAvatarUrl
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class R34AvatarSearchScrollWiggleTest {

    @Test
    fun `AgentSummary decodes string, numeric, and null avatarVersion plus boolean awaitingUserResponse`() {
        val raw = """
            [
              {
                "id": "ikun-bot",
                "name": "ikun 总管",
                "avatarVersion": "v1",
                "avatarShape": null,
                "avatarColor": null,
                "awaitingUserResponse": false
              },
              {
                "id": "main",
                "name": "New Agent",
                "avatarVersion": "a8f2c9",
                "awaitingUserResponse": true
              },
              {
                "id": "num-bot",
                "name": "Numeric Bot",
                "avatarVersion": 42
              },
              {
                "id": "plain-bot",
                "name": "Plain Bot",
                "avatarVersion": null
              }
            ]
        """.trimIndent()
        val arr = Json.parseToJsonElement(raw) as kotlinx.serialization.json.JsonArray
        val decoded = arr.mapNotNull { HostEventDecoder.decodeAgentSummaryLenient(it) }
        assertEquals(4, decoded.size)
        assertEquals("v1", decoded[0].avatarVersion)
        assertEquals(HomeGroupKey.READ, TranscriptNormalizer.classifyGroup(decoded[0]))
        assertEquals("a8f2c9", decoded[1].avatarVersion)
        assertEquals(HomeGroupKey.PENDING, TranscriptNormalizer.classifyGroup(decoded[1]))
        assertEquals("42", decoded[2].avatarVersion)
        assertNull(decoded[3].avatarVersion)
    }

    @Test
    fun `SSE agents frame never drops custom-avatar bots`() {
        val frame = SseFrame(
            event = "agents",
            data = """
                {
                  "channel": "agents",
                  "payload": {
                    "activeAgentId": "main",
                    "agents": [
                      {"id": "ikun", "name": "ikun 总管", "avatarVersion": "hash-123"},
                      {"id": "main", "name": "New Agent", "avatarVersion": "v2", "awaitingUserResponse": false},
                      {"id": "default", "name": "通用 bot"}
                    ]
                  }
                }
            """.trimIndent()
        )
        val ev = HostEventDecoder.decodeEventFrame(frame) as? HostEvent.AgentsReplaced
        assertNotNull(ev)
        assertEquals(3, ev!!.agents.size)
        assertEquals("hash-123", ev.agents.first { it.id == "ikun" }.avatarVersion)
        assertEquals("v2", ev.agents.first { it.id == "main" }.avatarVersion)
    }

    @Test
    fun `resolveAvatarUrl synthesizes avatars endpoint for slim old-host payloads`() {
        val slim = AgentSummary(id = "ikun bot", avatarUrl = null, avatarDataUrl = null, avatarVersion = "v1")
        assertEquals(
            "http://192.168.1.10:18990/avatars/ikun%20bot?v=v1",
            resolveAvatarUrl(slim, "http://192.168.1.10:18990/")
        )

        val zeroVer = AgentSummary(id = "plain", avatarUrl = null, avatarDataUrl = null, avatarVersion = "0")
        assertNull(resolveAvatarUrl(zeroVer, "http://192.168.1.10:18990"))

        val nullVer = AgentSummary(id = "plain2", avatarUrl = null, avatarDataUrl = null, avatarVersion = null)
        assertNull(resolveAvatarUrl(nullVer, "http://192.168.1.10:18990"))
    }

    @Test
    fun `computeJumpFabScrollDownState hides on scroll up, shows on scroll down, hides at bottom`() {
        // Scrolling UP (index/offset increasing in reverseLayout = true): hide
        assertFalse(
            computeJumpFabScrollDownState(
                previous = JumpFabScrollSample(1, 100),
                current = JumpFabScrollSample(1, 180),
                avgItemHeightPx = 200f,
                wasShowingOnScrollDown = true,
                isScrolledPastThreshold = true
            )
        )

        // Scrolling DOWN (index/offset decreasing in reverseLayout = true): show
        assertTrue(
            computeJumpFabScrollDownState(
                previous = JumpFabScrollSample(3, 50),
                current = JumpFabScrollSample(2, 200),
                avgItemHeightPx = 200f,
                wasShowingOnScrollDown = false,
                isScrolledPastThreshold = true
            )
        )

        // Reached bottom: always hide
        assertFalse(
            computeJumpFabScrollDownState(
                previous = JumpFabScrollSample(1, 20),
                current = JumpFabScrollSample(0, 0),
                avgItemHeightPx = 200f,
                wasShowingOnScrollDown = true,
                isScrolledPastThreshold = false
            )
        )

        // Tiny jitter below hysteresis preserves prior state
        assertFalse(
            computeJumpFabScrollDownState(
                previous = JumpFabScrollSample(2, 100),
                current = JumpFabScrollSample(2, 92),
                avgItemHeightPx = 200f,
                wasShowingOnScrollDown = false,
                isScrolledPastThreshold = true
            )
        )
        assertTrue(
            computeJumpFabScrollDownState(
                previous = JumpFabScrollSample(2, 100),
                current = JumpFabScrollSample(2, 108),
                avgItemHeightPx = 200f,
                wasShowingOnScrollDown = true,
                isScrolledPastThreshold = true
            )
        )
    }
}
