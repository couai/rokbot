package dev.rokbot.app

import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.repo.extractPeekPreviewBubbles
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PeekPreviewTest {

    @Test
    fun `extractPeekPreviewBubbles filters system voice branched entries strips markdown and keeps last 4`() {
        val entries = listOf(
            TranscriptEntry(id = "e0", kind = "message", role = "user", content = "Branched msg", branched = true),
            TranscriptEntry(id = "e1", kind = "message", role = "system", content = "System prompt"),
            TranscriptEntry(id = "e2", kind = "message", role = "assistant", channel = "voice:1", content = "Voice transcript"),
            TranscriptEntry(id = "e3", kind = "tool-call", name = "shell", content = "ls"),
            TranscriptEntry(id = "e4", kind = "message", role = "user", content = "Old message"),
            TranscriptEntry(id = "e5", kind = "message", role = "assistant", content = "**Bold** reply 1"),
            TranscriptEntry(id = "e6", kind = "message", role = "user", content = "   "),
            TranscriptEntry(id = "e7", kind = "message", role = "user", content = "Follow up 2"),
            TranscriptEntry(id = "e8", kind = "send-message", role = "assistant", content = "Answer `code` 3"),
            TranscriptEntry(id = "e9", kind = "message", role = "user", content = "Final ping 4")
        )

        val bubbles = extractPeekPreviewBubbles(entries, maxMessages = 4)

        assertEquals(4, bubbles.size)
        assertEquals(listOf("e5", "e7", "e8", "e9"), bubbles.map { it.id })
        assertFalse(bubbles[0].isUser)
        assertTrue(bubbles[0].text.contains("Bold reply 1"))
        assertFalse(bubbles[0].text.contains("**"))
        assertTrue(bubbles[1].isUser)
        assertEquals("Follow up 2", bubbles[1].text)
        assertFalse(bubbles[2].isUser)
        assertTrue(bubbles[2].text.contains("code"))
        assertTrue(bubbles[3].isUser)
        assertEquals("Final ping 4", bubbles[3].text)
    }
}
