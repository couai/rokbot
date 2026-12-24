package dev.rokbot.app

import dev.rokbot.app.data.local.HostKeyHelper
import dev.rokbot.app.data.model.BoxDiskPressure
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.ui.chat.ChatRowModel
import dev.rokbot.app.ui.chat.ChatScrollMode
import dev.rokbot.app.ui.chat.formatComposerPlaceholder
import dev.rokbot.app.ui.chat.isUnreadDividerAboveViewport
import dev.rokbot.app.ui.chat.resolveLazyUnreadDividerIndex
import dev.rokbot.app.ui.chat.resolveScrollModeAfterJumpToUnread
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class Round6TrackCUnitTest {

    @Test
    fun `C1 resolveLazyUnreadDividerIndex accounts for living_bot_activity_row at index 0`() {
        val noDivider = listOf(
            ChatRowModel.TimestampHeader("ts-1", "Today")
        )
        assertEquals(-1, resolveLazyUnreadDividerIndex(noDivider))

        val dividerAtZero = listOf(
            ChatRowModel.NewUnreadDivider(),
            ChatRowModel.TimestampHeader("ts-1", "Today")
        )
        assertEquals(1, resolveLazyUnreadDividerIndex(dividerAtZero))

        val dividerAtThree = listOf(
            ChatRowModel.TimestampHeader("ts-3", "Now"),
            ChatRowModel.QueuedDivider(),
            ChatRowModel.TimestampHeader("ts-2", "10:00"),
            ChatRowModel.NewUnreadDivider()
        )
        assertEquals(4, resolveLazyUnreadDividerIndex(dividerAtThree))
    }

    @Test
    fun `C1 isUnreadDividerAboveViewport detects offscreen divider in reverseLayout`() {
        // Above visible viewport (lazyDividerIdx 12 > lastVisibleIndex 8)
        assertTrue(
            isUnreadDividerAboveViewport(
                lazyDividerIdx = 12,
                lastVisibleIndex = 8,
                isMultiSelect = false,
                showFindBar = false
            )
        )

        // Visible or below visible viewport (lazyDividerIdx <= lastVisibleIndex)
        assertFalse(
            isUnreadDividerAboveViewport(
                lazyDividerIdx = 8,
                lastVisibleIndex = 8,
                isMultiSelect = false,
                showFindBar = false
            )
        )
        assertFalse(
            isUnreadDividerAboveViewport(
                lazyDividerIdx = 5,
                lastVisibleIndex = 8,
                isMultiSelect = false,
                showFindBar = false
            )
        )

        // Hidden when missing divider, before initial layout, in multi-select, or in find bar
        assertFalse(isUnreadDividerAboveViewport(-1, 0, isMultiSelect = false, showFindBar = false))
        assertFalse(isUnreadDividerAboveViewport(12, null, isMultiSelect = false, showFindBar = false))
        assertFalse(isUnreadDividerAboveViewport(12, 8, isMultiSelect = true, showFindBar = false))
        assertFalse(isUnreadDividerAboveViewport(12, 8, isMultiSelect = false, showFindBar = true))
        assertEquals(ChatScrollMode.FREE, resolveScrollModeAfterJumpToUnread())
    }

    @Test
    fun `C2 formatComposerPlaceholder appends @ mention hint only for group chats`() {
        assertEquals("Ask Alice", formatComposerPlaceholder("Alice", isGroupChat = false, isZh = false))
        assertEquals("向 Alice 提问", formatComposerPlaceholder("Alice", isGroupChat = false, isZh = true))
        assertEquals(
            "Ask Engineering Team · @ to mention",
            formatComposerPlaceholder("Engineering Team", isGroupChat = true, isZh = false)
        )
        assertEquals(
            "向 工程组 提问 · @ 提及成员",
            formatComposerPlaceholder("工程组", isGroupChat = true, isZh = true)
        )
    }

    @Test
    fun `R8 parseDiskPressurePayload rejects empty 0MB and non-warning payloads`() {
        assertNull(HostEventDecoder.parseDiskPressurePayload(null))
        assertNull(HostEventDecoder.parseDiskPressurePayload(JsonNull))
        assertNull(HostEventDecoder.parseDiskPressurePayload(buildJsonObject {}))
        assertNull(HostEventDecoder.parseDiskPressurePayload(buildJsonObject {
            put("level", "warn")
            put("freeBytes", 0L)
            put("totalBytes", 0L)
        }))
        assertNull(HostEventDecoder.parseDiskPressurePayload(buildJsonObject {
            put("level", "ok")
            put("freeBytes", 1024L * 1024L * 512L)
            put("totalBytes", 1024L * 1024L * 10240L)
        }))
        assertNull(HostEventDecoder.parseDiskPressurePayload(buildJsonObject {
            put("level", "warn")
            put("active", false)
            put("freeBytes", 1024L * 1024L * 512L)
        }))
        val valid = HostEventDecoder.parseDiskPressurePayload(buildJsonObject {
            put("level", "critical")
            put("freeMb", 256)
            put("totalMb", 2048)
        })
        assertNotNull(valid)
        assertTrue(valid!!.isActiveWarning)
        assertEquals(256L * 1024L * 1024L, valid.freeBytes)
        assertFalse(BoxDiskPressure(level = "warn", freeBytes = 0L, totalBytes = 0L).isActiveWarning)
    }

    @Test
    fun `R8 HostKeyHelper distinguishes accounts on same host when deviceId is blank`() {
        val alice = HostKeyHelper.hostId("https://host.local/", "", "alice")
        val bob = HostKeyHelper.hostId("https://host.local", null, "bob")
        assertNotEquals(alice, bob)
    }
}
