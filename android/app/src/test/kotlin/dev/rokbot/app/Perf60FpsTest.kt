package dev.rokbot.app

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.unit.sp
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.repo.ChatRepository
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.ui.chat.ComposerSyntaxVisualTransformation
import dev.rokbot.app.ui.chat.buildInlineAnnotatedString
import dev.rokbot.app.ui.chat.findComposerHighlightRanges
import dev.rokbot.app.ui.theme.TimeFormatter
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotSame
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.time.Instant
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeFormatter
import java.util.Locale

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class Perf60FpsTest {

    @Test
    fun plainParagraphProducesConstantSpanCountNotPerChar() {
        val plain = "Hello world from RokBot performance test. ".repeat(25) // > 1000 chars
        assertTrue(plain.length >= 1000)

        val annotated = buildInlineAnnotatedString(
            raw = plain,
            textColor = Color.Black,
            linkColor = Color.Blue,
            inlineCodeSize = 13.sp,
            allAgents = listOf(AgentSummary(id = "bot-1", name = "Alpha")),
            outTargets = LinkedHashMap(),
            onOpenUrl = {}
        )

        assertEquals(plain, annotated.text)
        assertTrue(
            "Expected O(1) span ranges for plain text, got ${annotated.spanStyles.size}",
            annotated.spanStyles.size <= 2
        )
    }

    @Test
    fun timeFormatterMatchesJavaTimeAcrossRanges() {
        val zone = ZoneId.of("UTC")
        val now = ZonedDateTime.now(zone)

        val sameDayMs = now.withHour(9).withMinute(5).withSecond(0).withNano(0).toInstant().toEpochMilli()
        val expectedClock = DateTimeFormatter.ofPattern("HH:mm", Locale.US)
            .format(Instant.ofEpochMilli(sameDayMs).atZone(zone))
        assertEquals(expectedClock, TimeFormatter.formatClock(sameDayMs, "UTC"))
        assertEquals(expectedClock, TimeFormatter.formatListTimestamp(sameDayMs, isZh = false, timeZoneId = "UTC"))
        assertEquals("Today $expectedClock", TimeFormatter.formatSeparatorTimestamp(sameDayMs, isZh = false, timeZoneId = "UTC"))
        assertEquals("今天 $expectedClock", TimeFormatter.formatSeparatorTimestamp(sameDayMs, isZh = true, timeZoneId = "UTC"))

        val yesterdayMs = now.minusDays(1).withHour(14).withMinute(30).withSecond(0).withNano(0).toInstant().toEpochMilli()
        assertEquals("Yesterday", TimeFormatter.formatListTimestamp(yesterdayMs, isZh = false, timeZoneId = "UTC"))
        assertEquals("昨天", TimeFormatter.formatListTimestamp(yesterdayMs, isZh = true, timeZoneId = "UTC"))
        assertEquals("Yesterday 14:30", TimeFormatter.formatSeparatorTimestamp(yesterdayMs, isZh = false, timeZoneId = "UTC"))

        val priorYear = now.minusYears(1).withMonth(3).withDayOfMonth(15).withHour(8).withMinute(12).withSecond(0).withNano(0)
        val priorYearMs = priorYear.toInstant().toEpochMilli()
        assertEquals("${priorYear.year}/3/15", TimeFormatter.formatListTimestamp(priorYearMs, isZh = false, timeZoneId = "UTC"))
        assertEquals("${priorYear.year}/3/15 08:12", TimeFormatter.formatSeparatorTimestamp(priorYearMs, isZh = false, timeZoneId = "UTC"))
    }

    @Test
    fun reuseUnchangedNormalizedItemsPreservesReferenceIdentityOnStreamingTail() {
        val e1 = TranscriptEntry(kind = "message", id = "e1", seq = 1L, timestampMs = 1000L, role = "user", content = "Hi")
        val e2 = TranscriptEntry(kind = "message", id = "e2", seq = 2L, timestampMs = 2000L, role = "assistant", content = "Hello", isStreaming = true)
        val prev = TranscriptNormalizer.normalizeTranscript(listOf(e1, e2))

        val e2Updated = e2.copy(content = "Hello, world!")
        val rawNext = TranscriptNormalizer.normalizeTranscript(listOf(e1, e2Updated))
        val reused = TranscriptNormalizer.reuseUnchangedItems(prev, rawNext)

        assertEquals(2, reused.size)
        assertSame(prev[0], reused[0])
        assertNotSame(prev[1], reused[1])
        assertEquals("Hello, world!", (reused[1] as NormalizedChatItem.MessageBubble).content)
    }

    @Test
    fun unreadAnchorSkipsBotRepliesBeforeLatestUserMessageAndSupportsExplicitUnread() {
        val entries = listOf(
            TranscriptEntry(kind = "message", id = "u1", seq = 1L, timestampMs = 1_000L, role = "user", content = "First"),
            TranscriptEntry(kind = "message", id = "b1", seq = 2L, timestampMs = 2_000L, role = "assistant", content = "Old reply 1"),
            TranscriptEntry(kind = "message", id = "b2", seq = 3L, timestampMs = 3_000L, role = "assistant", content = "Old reply 2"),
            TranscriptEntry(kind = "message", id = "u2", seq = 4L, timestampMs = 4_000L, role = "user", content = "Follow-up")
        )

        // When user sent the newest message, no unread anchor should exist.
        assertNull(
            ChatRepository.resolveUnreadAnchorFromLastRead(
                entries = entries,
                lastReadEntryId = "u1",
                lastViewedAtMs = 1_500L,
                isExplicitUnread = false
            )
        )

        // When a bot replies after the latest user message, anchor lands on that reply.
        val withNewReply = entries + TranscriptEntry(
            kind = "message", id = "b3", seq = 5L, timestampMs = 5_000L, role = "assistant", content = "Fresh reply"
        )
        assertEquals(
            "b3",
            ChatRepository.resolveUnreadAnchorFromLastRead(
                entries = withNewReply,
                lastReadEntryId = "u1",
                lastViewedAtMs = 1_500L,
                isExplicitUnread = false
            )
        )

        // Explicit manual mark-as-unread still anchors at the chosen historical message.
        assertEquals(
            "b1",
            ChatRepository.resolveUnreadAnchorFromLastRead(
                entries = entries,
                lastReadEntryId = "u1",
                lastViewedAtMs = 1_500L,
                isExplicitUnread = true
            )
        )
    }

    @Test
    fun composerSyntaxTransformationEqualsAndShortCircuits() {
        val a = ComposerSyntaxVisualTransformation(listOf("Alpha"), 3, Color.Blue, Color.Red)
        val b = ComposerSyntaxVisualTransformation(listOf("Alpha"), 3, Color.Blue, Color.Red)
        assertEquals(a, b)
        assertEquals(a.hashCode(), b.hashCode())
        assertTrue(findComposerHighlightRanges("plain message without special chars", setOf("Alpha")).isEmpty())
        val plain = AnnotatedString("plain message")
        assertSame(plain, a.filter(plain).text)
    }
}
