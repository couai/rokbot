package dev.rokbot.app.data.repo

import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.remote.HostEvent
import dev.rokbot.app.data.remote.HostEventDecoder
import dev.rokbot.app.data.remote.SseFrame
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ReactionsAndFeedbackTest {

    private val json = HostEventDecoder.json

    @Test
    fun parsesReactionsAndFeedbackOnTranscriptEntries() {
        val raw = """
            {"kind":"message","id":"m1","seq":3,"role":"assistant","content":"hi",
             "reactions":{"👍":["u1","u2"],"❤️":["u1"],"😂":[]},"feedback":"up"}
        """.trimIndent()
        val entry = json.decodeFromString<TranscriptEntry>(raw)
        assertEquals(listOf("u1", "u2"), entry.reactions?.get("👍"))
        assertEquals("up", entry.feedback)

        val bubble = TranscriptNormalizer.normalizeTranscript(listOf(entry)).single() as NormalizedChatItem.MessageBubble
        // Empty buckets are dropped.
        assertEquals(setOf("👍", "❤️"), bubble.reactions.keys)
        assertEquals(2, bubble.reactions["👍"]?.size)
        assertEquals("up", bubble.feedback)
    }

    @Test
    fun entriesWithoutReactionsStillDecode() {
        val entry = json.decodeFromString<TranscriptEntry>(
            """{"kind":"message","id":"m2","seq":1,"role":"user","content":"yo","feedback":null}"""
        )
        assertNull(entry.reactions)
        assertNull(entry.feedback)
        val bubble = TranscriptNormalizer.normalizeTranscript(listOf(entry)).single() as NormalizedChatItem.MessageBubble
        assertTrue(bubble.reactions.isEmpty())
    }

    @Test
    fun toggleReactionAddsRemovesAndDropsEmptyBuckets() {
        val start = mapOf("👍" to listOf("u2"))
        val added = TranscriptNormalizer.toggleReaction(start, "👍", "me")
        assertEquals(listOf("u2", "me"), added["👍"])

        val newEmoji = TranscriptNormalizer.toggleReaction(added, "🔥", "me")
        assertEquals(listOf("me"), newEmoji["🔥"])

        val removed = TranscriptNormalizer.toggleReaction(newEmoji, "🔥", "me")
        assertFalse(removed.containsKey("🔥"))

        val fromNull = TranscriptNormalizer.toggleReaction(null, "❤️", "me")
        assertEquals(mapOf("❤️" to listOf("me")), fromNull)
    }

    @Test
    fun transcriptUpdatedFrameAcceptsActiveAgentIdFallback() {
        val frame = SseFrame(
            event = "transcript",
            data = """{"channel":"transcript","payload":{"type":"updated","activeAgentId":"bot-1","entry":{"kind":"message","id":"m1","seq":2,"role":"assistant","content":"x","reactions":{"🔥":["u1"]}}}}"""
        )
        val ev = HostEventDecoder.decodeEventFrame(frame)
        assertTrue(ev is HostEvent.TranscriptUpdated)
        ev as HostEvent.TranscriptUpdated
        assertEquals("bot-1", ev.agentId)
        assertEquals(listOf("u1"), ev.entry.reactions?.get("🔥"))
    }
}
