package dev.rokbot.app

import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.repo.isActiveChatTranscriptStale
import dev.rokbot.app.data.repo.mergeRefreshedTranscriptWindow
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class R39ForegroundChatSyncTest {

    private fun entry(id: String, seq: Long, ts: Long, text: String = id) = TranscriptEntry(
        kind = "message",
        id = id,
        seq = seq,
        timestampMs = ts,
        role = "assistant",
        text = text
    )

    @Test
    fun `mergeRefreshedTranscriptWindow preserves older paged history and appends new messages on overlap`() {
        val existing = listOf(
            entry("e1", 1, 1000),
            entry("e2", 2, 2000),
            entry("e3", 3, 3000, text = "streaming-partial")
        )
        val fresh = listOf(
            entry("e2", 2, 2000),
            entry("e3", 3, 3000, text = "final-complete"),
            entry("e4", 4, 4000, text = "new-bg-reply")
        )
        val (merged, nextCursor) = mergeRefreshedTranscriptWindow(
            existingEntries = existing,
            freshWindowEntries = fresh,
            existingNextBeforeSeq = 1L,
            freshNextBeforeSeq = 2L
        )
        assertEquals(listOf("e1", "e2", "e3", "e4"), merged.map { it.id })
        assertEquals("final-complete", merged[2].text)
        assertEquals(1L, nextCursor)
    }

    @Test
    fun `mergeRefreshedTranscriptWindow replaces cleanly when there is a gap or empty existing list`() {
        val existing = listOf(entry("e1", 1, 1000), entry("e2", 2, 2000))
        val gappedFresh = listOf(entry("e90", 90, 90000), entry("e91", 91, 91000))
        val (gappedMerged, gappedCursor) = mergeRefreshedTranscriptWindow(
            existingEntries = existing,
            freshWindowEntries = gappedFresh,
            existingNextBeforeSeq = null,
            freshNextBeforeSeq = 90L
        )
        assertEquals(listOf("e90", "e91"), gappedMerged.map { it.id })
        assertEquals(90L, gappedCursor)

        val (emptyMerged, emptyCursor) = mergeRefreshedTranscriptWindow(
            existingEntries = emptyList(),
            freshWindowEntries = gappedFresh,
            existingNextBeforeSeq = 5L,
            freshNextBeforeSeq = 90L
        )
        assertEquals(listOf("e90", "e91"), emptyMerged.map { it.id })
        assertEquals(90L, emptyCursor)
    }

    @Test
    fun `isActiveChatTranscriptStale detects missing ids and newer timestamps`() {
        val loaded = listOf(
            entry("e1", 1, 1000),
            entry("e2", 2, 5000),
            entry("local-pending", 3, 99999)
        )
        assertTrue(isActiveChatTranscriptStale(AgentSummary(id = "a1", newestEntryId = "e3"), loaded))
        assertTrue(isActiveChatTranscriptStale(AgentSummary(id = "a1", lastMessageId = "e3"), loaded))
        assertTrue(isActiveChatTranscriptStale(AgentSummary(id = "a1", lastMessageAt = 6500), loaded))
        assertFalse(
            isActiveChatTranscriptStale(
                AgentSummary(id = "a1", newestEntryId = "e2", lastMessageId = "e2", lastMessageAt = 5500),
                loaded
            )
        )
    }
}
