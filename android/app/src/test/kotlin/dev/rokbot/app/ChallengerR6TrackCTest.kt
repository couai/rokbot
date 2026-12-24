package dev.rokbot.app

import dev.rokbot.app.ui.chat.ChatRowModel
import dev.rokbot.app.ui.chat.ChatScrollMode
import dev.rokbot.app.ui.chat.formatComposerPlaceholder
import dev.rokbot.app.ui.chat.isUnreadDividerAboveViewport
import dev.rokbot.app.ui.chat.resolveLazyUnreadDividerIndex
import dev.rokbot.app.ui.chat.resolveScrollModeAfterJumpToUnread
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ChallengerR6TrackCTest {

    @Test
    fun `C1 resolveLazyUnreadDividerIndex handles empty, absent, single, and multiple dividers`() {
        assertEquals(-1, resolveLazyUnreadDividerIndex(emptyList()))
        assertEquals(-1, resolveLazyUnreadDividerIndex(listOf(ChatRowModel.QueuedDivider())))

        val multipleDividers = listOf(
            ChatRowModel.TimestampHeader("ts-1", "Now"),
            ChatRowModel.NewUnreadDivider("new-a"),
            ChatRowModel.TimestampHeader("ts-2", "Earlier"),
            ChatRowModel.NewUnreadDivider("new-b")
        )
        // First divider at reversed index 1 -> lazy index 2 (after living_bot_activity_row at 0)
        assertEquals(2, resolveLazyUnreadDividerIndex(multipleDividers))
    }

    @Test
    fun `C1 isUnreadDividerAboveViewport boundary transitions at exact lastVisibleIndex`() {
        // Boundary: lazyDividerIdx = 1 (first item after activity row) with only activity row visible (0) -> true
        assertTrue(
            isUnreadDividerAboveViewport(
                lazyDividerIdx = 1,
                lastVisibleIndex = 0,
                isMultiSelect = false,
                showFindBar = false
            )
        )

        // Exact boundary: lazyDividerIdx == lastVisibleIndex -> false (visible in viewport)
        assertFalse(
            isUnreadDividerAboveViewport(
                lazyDividerIdx = 5,
                lastVisibleIndex = 5,
                isMultiSelect = false,
                showFindBar = false
            )
        )

        // One above: lazyDividerIdx == lastVisibleIndex + 1 -> true
        assertTrue(
            isUnreadDividerAboveViewport(
                lazyDividerIdx = 6,
                lastVisibleIndex = 5,
                isMultiSelect = false,
                showFindBar = false
            )
        )

        // Suppressed when both multi-select and find bar active, or negative index
        assertFalse(isUnreadDividerAboveViewport(6, 5, isMultiSelect = true, showFindBar = true))
        assertFalse(isUnreadDividerAboveViewport(-1, 5, isMultiSelect = false, showFindBar = false))
        assertFalse(isUnreadDividerAboveViewport(0, null, isMultiSelect = false, showFindBar = false))

        assertEquals(ChatScrollMode.FREE, resolveScrollModeAfterJumpToUnread())
    }

    @Test
    fun `C2 formatComposerPlaceholder handles solo vs group in zh and en`() {
        assertEquals("Ask Bot", formatComposerPlaceholder("Bot", isGroupChat = false, isZh = false))
        assertEquals("向 Bot 提问", formatComposerPlaceholder("Bot", isGroupChat = false, isZh = true))
        assertEquals(
            "Ask Council · @ to mention",
            formatComposerPlaceholder("Council", isGroupChat = true, isZh = false)
        )
        assertEquals(
            "向 议事厅 提问 · @ 提及成员",
            formatComposerPlaceholder("议事厅", isGroupChat = true, isZh = true)
        )
    }
}
