package dev.rokbot.app

import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.EntryAgentRef
import dev.rokbot.app.data.model.EntryAuthor
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.repo.ChatSessionState
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.chat.ChatLinkRoute
import dev.rokbot.app.ui.chat.ProseElement
import dev.rokbot.app.ui.chat.classifyChatLinkRoute
import dev.rokbot.app.ui.chat.computeExpectsUnreadAnchorOnEntry
import dev.rokbot.app.ui.chat.computeProseElementTopSpacingDp
import dev.rokbot.app.ui.chat.extractAgentIdFromDeepLink
import dev.rokbot.app.ui.chat.shouldShowJumpToUnreadPill
import dev.rokbot.nativeapp.AppContextHolder
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class R40AgentExchangeAndBotLinkTest {

    @Test
    fun `extractAgentIdFromDeepLink parses all supported bot link schemes and rejects non-bot links`() {
        assertEquals("agent-sec-1", extractAgentIdFromDeepLink("rokbot://app/v1/chat?id=agent-sec-1"))
        assertEquals("agent-sec-1", extractAgentIdFromDeepLink("rokbot://app/v1/chat?agentId=agent-sec-1&foo=bar"))
        assertEquals("agent-sec-1", extractAgentIdFromDeepLink("rokbot://app/v1/agent/agent-sec-1"))
        assertEquals("agent-sec-1", extractAgentIdFromDeepLink("rokbot://agent/agent-sec-1"))
        assertEquals("agent-sec-1", extractAgentIdFromDeepLink("rokbot://chat/agent-sec-1"))
        assertEquals("agent-sec-1", extractAgentIdFromDeepLink("rokbot://bot/agent-sec-1"))
        assertEquals("agent-sec-1", extractAgentIdFromDeepLink("rokbot://agent/agent-sec-1"))
        assertEquals("agent-sec-1", extractAgentIdFromDeepLink("rokbot-local://agent/agent-sec-1"))
        assertEquals("agent-sec-1", extractAgentIdFromDeepLink("sand://app/v1/chat?id=agent-sec-1"))
        assertEquals("agent-sec-1", extractAgentIdFromDeepLink("sand://agent/agent-sec-1"))

        assertNull(extractAgentIdFromDeepLink("https://example.com/chat?id=1"))
        assertNull(extractAgentIdFromDeepLink("rokbot://app/v1/canvas/cnv-123"))
        assertNull(extractAgentIdFromDeepLink("rokbot://settings/usage"))
        assertNull(extractAgentIdFromDeepLink("rokbot-local://settings/updates"))
        assertNull(extractAgentIdFromDeepLink("rokbot://agent/../secret"))
        assertNull(extractAgentIdFromDeepLink(""))
    }

    @Test
    fun `AppContextHolder normalizeDeepLink normalizes all bot deep links to rokbot-local agent`() {
        assertEquals("rokbot-local://agent/agent-sec-1", AppContextHolder.normalizeDeepLink("rokbot://app/v1/chat?id=agent-sec-1"))
        assertEquals("rokbot-local://agent/agent-sec-1", AppContextHolder.normalizeDeepLink("rokbot://app/v1/agent/agent-sec-1"))
        assertEquals("rokbot-local://agent/agent-sec-1", AppContextHolder.normalizeDeepLink("rokbot://bot/agent-sec-1"))
        assertEquals("rokbot-local://agent/agent-sec-1", AppContextHolder.normalizeDeepLink("sand://app/v1/chat?id=agent-sec-1"))
        assertEquals("rokbot-local://agent/agent-sec-1", AppContextHolder.normalizeDeepLink("sand://agent/agent-sec-1"))
        assertEquals("rokbot-local://agent/agent-sec-1", AppContextHolder.normalizeDeepLink("rokbot://chat/agent-sec-1"))
    }

    @Test
    fun `filterAgentExchangeEntries matches string object toAgent message refs deduplicates and sorts`() {
        val entries = listOf(
            TranscriptEntry(
                kind = "message",
                id = "m-normal",
                seq = 1,
                timestampMs = 1000,
                role = "user",
                content = "normal chat"
            ),
            TranscriptEntry(
                kind = "message",
                id = "m-other",
                seq = 2,
                timestampMs = 2000,
                fromAgent = buildJsonObject {
                    put("id", "other-bot")
                    put("name", "Other")
                },
                content = "from other"
            ),
            TranscriptEntry(
                kind = "message",
                id = "m-out",
                seq = 4,
                timestampMs = 4000,
                toAgent = EntryAgentRef(kind = "agent", id = "sec-1", name = "安全"),
                content = "请先做只读核验"
            ),
            TranscriptEntry(
                kind = "message",
                id = "m-in-old",
                seq = 3,
                timestampMs = 3000,
                fromAgent = JsonPrimitive("sec-1"),
                content = "old"
            ),
            TranscriptEntry(
                kind = "message",
                id = "m-in-old",
                seq = 3,
                timestampMs = 3000,
                fromAgent = buildJsonObject {
                    put("id", "sec-1")
                    put("name", "安全")
                },
                content = "收到，开始核验"
            ),
            TranscriptEntry(
                kind = "send-message",
                id = "m-msg-obj",
                seq = 5,
                timestampMs = 5000,
                message = buildJsonObject {
                    put("content", "核验中")
                    put("toAgent", buildJsonObject { put("id", "sec-1") })
                }
            )
        )

        val filtered = TranscriptNormalizer.filterAgentExchangeEntries(
            entries = entries,
            selfAgentId = "main-1",
            peerAgentId = "sec-1",
            peerName = "安全"
        )
        assertEquals(listOf("m-in-old", "m-out", "m-msg-obj"), filtered.map { it.id })
        assertEquals("收到，开始核验", filtered.first().content)

        val extracted = TranscriptNormalizer.extractAgentExchangeMessages(
            entries = filtered,
            selfAgentId = "main-1",
            selfAgentName = "琉璃剧场",
            peerAgentId = "sec-1",
            peerName = "安全",
            allAgents = listOf(
                AgentSummary(id = "main-1", name = "琉璃剧场"),
                AgentSummary(id = "sec-1", name = "安全")
            )
        )
        assertEquals(3, extracted.size)
        assertTrue(extracted[0].isFromPeer)
        assertEquals("安全", extracted[0].senderName)
        assertFalse(extracted[1].isFromPeer)
        assertEquals("琉璃剧场", extracted[1].senderName)
        assertFalse(extracted[2].isFromPeer)
        assertEquals("核验中", extracted[2].content)
    }

    @Test
    fun `peer perspective fallback flips sender direction accurately`() {
        val peerTranscript = listOf(
            TranscriptEntry(
                kind = "message",
                id = "p-from-self",
                seq = 10,
                timestampMs = 10000,
                fromAgent = buildJsonObject { put("id", "main-1") },
                content = "handoff prompt"
            ),
            TranscriptEntry(
                kind = "message",
                id = "p-from-peer",
                seq = 11,
                timestampMs = 11000,
                author = EntryAuthor(id = "sec-1", name = "安全"),
                toAgent = EntryAgentRef(kind = "agent", id = "main-1"),
                content = "done checking"
            )
        )

        val matched = TranscriptNormalizer.filterAgentExchangeEntries(
            entries = peerTranscript,
            selfAgentId = "main-1",
            peerAgentId = "sec-1",
            fromPeerPerspective = true
        ).map {
            TranscriptNormalizer.normalizeExchangeEntryFromPeerPerspective(
                entry = it,
                selfAgentId = "main-1",
                peerAgentId = "sec-1",
                peerName = "安全"
            )
        }

        val msgs = TranscriptNormalizer.extractAgentExchangeMessages(
            entries = matched,
            selfAgentId = "main-1",
            selfAgentName = "琉璃剧场",
            peerAgentId = "sec-1",
            peerName = "安全"
        )
        assertEquals(2, msgs.size)
        assertFalse(msgs[0].isFromPeer)
        assertEquals("琉璃剧场", msgs[0].senderName)
        assertTrue(msgs[1].isFromPeer)
        assertEquals("安全", msgs[1].senderName)
    }

    @Test
    fun `computeExpectsUnreadAnchorOnEntry detects unread chats and skips read or explicit jumps`() {
        val unreadAgent = AgentSummary(id = "bot-a", name = "A", hasUnread = true, unreadCount = 2)
        val readAgent = AgentSummary(id = "bot-b", name = "B", hasUnread = false, unreadCount = 0)
        val anchoredState = ChatSessionState(agentId = "bot-b", unreadAnchorEntryId = "e-9")

        assertTrue(computeExpectsUnreadAnchorOnEntry(unreadAgent, ChatSessionState(), "bot-a", null))
        assertFalse(computeExpectsUnreadAnchorOnEntry(readAgent, ChatSessionState(), "bot-b", null))
        assertTrue(computeExpectsUnreadAnchorOnEntry(readAgent, anchoredState, "bot-b", null))
        assertFalse(computeExpectsUnreadAnchorOnEntry(unreadAgent, anchoredState, "bot-a", "jump-1"))
    }

    @Test
    fun `shouldShowJumpToUnreadPill hides before settle and permanently hides once seen`() {
        assertFalse(
            shouldShowJumpToUnreadPill(
                lazyDividerIdx = 8,
                lastVisibleIndex = 4,
                isMultiSelect = false,
                showFindBar = false,
                hasSeenUnreadDivider = false,
                initialScrollSettled = false
            )
        )
        assertTrue(
            shouldShowJumpToUnreadPill(
                lazyDividerIdx = 8,
                lastVisibleIndex = 4,
                isMultiSelect = false,
                showFindBar = false,
                hasSeenUnreadDivider = false,
                initialScrollSettled = true
            )
        )
        // Once the divider has been seen / jumped to, scrolling back down must NOT re-show the pill
        assertFalse(
            shouldShowJumpToUnreadPill(
                lazyDividerIdx = 8,
                lastVisibleIndex = 2,
                isMultiSelect = false,
                showFindBar = false,
                hasSeenUnreadDivider = true,
                initialScrollSettled = true
            )
        )
    }

    @Test
    fun `classifyChatLinkRoute routes external web links outside in-app handler`() {
        assertEquals(
            ChatLinkRoute.ExternalWeb("https://agy.cosfoc.cn/?key=abc"),
            classifyChatLinkRoute("https://agy.cosfoc.cn/?key=abc")
        )
        assertEquals(
            ChatLinkRoute.Bot("sec-1"),
            classifyChatLinkRoute("rokbot://app/v1/chat?id=sec-1")
        )
        assertEquals(
            ChatLinkRoute.Canvas("cnv-abc"),
            classifyChatLinkRoute("rokbot://app/v1/canvas/cnv-abc")
        )
        assertEquals(
            ChatLinkRoute.InAppOther("rokbot://settings/usage"),
            classifyChatLinkRoute("rokbot://settings/usage")
        )
    }

    @Test
    fun `computeProseElementTopSpacingDp matches official paragraph and list rhythm`() {
        val para = ProseElement.Paragraph("hello")
        val bullet = ProseElement.BulletItem(0, "item")
        val h2 = ProseElement.Heading(2, "Title")

        assertEquals(0, computeProseElementTopSpacingDp(null, para))
        assertEquals(12, computeProseElementTopSpacingDp(para, para))
        assertEquals(4, computeProseElementTopSpacingDp(bullet, bullet))
        assertEquals(6, computeProseElementTopSpacingDp(h2, para))
        assertEquals(12, computeProseElementTopSpacingDp(para, h2))
        assertEquals(8, computeProseElementTopSpacingDp(bullet, ProseElement.OrderedItem(0, "1.", "next")))
    }
}
