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

    @Test
    fun `mergeRefreshedTranscriptWindow preserves newer SSE entries and updates during in-flight fetch`() {
        val existing = listOf(
            entry("e1", 1, 1000, text = "old"),
            entry("e2", 2, 2000, text = "voice-ready").copy(isStreaming = false, streaming = false),
            entry("e3", 3, 3000, text = "sse-bot-reply-during-fetch")
        )
        val staleFresh = listOf(
            entry("e1", 1, 1000, text = "old"),
            entry("e2", 2, 2000, text = "voice-synthesizing").copy(isStreaming = false, streaming = false)
        )
        val (merged, _) = mergeRefreshedTranscriptWindow(
            existingEntries = existing,
            freshWindowEntries = staleFresh,
            existingNextBeforeSeq = null,
            freshNextBeforeSeq = null,
            fetchStartRevision = 10L,
            entryRevisions = mapOf("e1" to 5L, "e2" to 11L, "e3" to 12L),
            removedRevisions = emptyMap()
        )
        assertEquals(listOf("e1", "e2", "e3"), merged.map { it.id })
        assertEquals("voice-ready", merged[1].text)
        assertEquals("sse-bot-reply-during-fetch", merged[2].text)

        // When existing was streaming and fresh has finalized text, prefer finalized fresh.
        val existingStreaming = listOf(
            entry("e2", 2, 2000, text = "partial").copy(isStreaming = true, streaming = true)
        )
        val freshFinal = listOf(
            entry("e2", 2, 2000, text = "finalized").copy(isStreaming = false, streaming = false)
        )
        val (finalMerged, _) = mergeRefreshedTranscriptWindow(
            existingEntries = existingStreaming,
            freshWindowEntries = freshFinal,
            existingNextBeforeSeq = null,
            freshNextBeforeSeq = null,
            fetchStartRevision = 10L,
            entryRevisions = mapOf("e2" to 11L),
            removedRevisions = emptyMap()
        )
        assertEquals("finalized", finalMerged.single().text)
    }

    @Test
    fun `mergeRefreshedTranscriptWindow preserves in-flight optimistic sends and reconciles on matching nonce`() {
        val localSending = entry("local-1", 4, 4000, text = "user msg").copy(
            role = "user",
            clientNonce = "n-1",
            localStatus = "sending"
        )
        val localAccepted = entry("local-2", 5, 5000, text = "accepted msg").copy(
            role = "user",
            clientNonce = "n-2",
            localStatus = "sending"
        )
        val staleFresh = listOf(entry("e1", 1, 1000))
        val (kept, _) = mergeRefreshedTranscriptWindow(
            existingEntries = listOf(entry("e1", 1, 1000), localSending, localAccepted),
            freshWindowEntries = staleFresh,
            existingNextBeforeSeq = null,
            freshNextBeforeSeq = null,
            fetchStartRevision = 10L,
            entryRevisions = mapOf("e1" to 1L, "local-1" to 2L, "local-2" to 11L),
            inFlightNonces = setOf("n-1")
        )
        assertEquals(listOf("e1", "local-1", "local-2"), kept.map { it.id })

        // Once server returns matching clientNonce, local-* is cleanly reconciled away.
        val freshWithEcho = listOf(
            entry("e1", 1, 1000),
            entry("u1", 2, 4000, text = "user msg").copy(role = "user", clientNonce = "n-1"),
            entry("u2", 3, 5000, text = "accepted msg").copy(role = "user", clientNonce = "n-2")
        )
        val (reconciled, _) = mergeRefreshedTranscriptWindow(
            existingEntries = listOf(entry("e1", 1, 1000), localSending, localAccepted),
            freshWindowEntries = freshWithEcho,
            existingNextBeforeSeq = null,
            freshNextBeforeSeq = null,
            fetchStartRevision = 10L,
            entryRevisions = mapOf("e1" to 1L, "local-1" to 2L, "local-2" to 11L),
            inFlightNonces = setOf("n-1")
        )
        assertEquals(listOf("e1", "u1", "u2"), reconciled.map { it.id })
    }

    @Test
    fun `mergeRefreshedTranscriptWindow respects remote deletions and prevents resurrection of mid-fetch removals`() {
        val existing = listOf(
            entry("e1", 1, 1000),
            entry("e2-remotely-deleted", 2, 2000),
            entry("e3-kept-sse", 3, 3000)
        )
        val fresh = listOf(
            entry("e1", 1, 1000),
            entry("e4-removed-mid-fetch", 4, 4000)
        )
        val (merged, _) = mergeRefreshedTranscriptWindow(
            existingEntries = existing,
            freshWindowEntries = fresh,
            existingNextBeforeSeq = null,
            freshNextBeforeSeq = null,
            fetchStartRevision = 10L,
            entryRevisions = mapOf("e1" to 1L, "e2-remotely-deleted" to 5L, "e3-kept-sse" to 12L),
            removedRevisions = mapOf("e4-removed-mid-fetch" to 13L)
        )
        assertEquals(listOf("e1", "e3-kept-sse"), merged.map { it.id })
    }
}
