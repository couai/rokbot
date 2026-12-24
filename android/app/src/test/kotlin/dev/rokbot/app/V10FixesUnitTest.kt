package dev.rokbot.app

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import dev.rokbot.app.data.model.AttachmentRef
import dev.rokbot.app.data.model.NotificationItem
import dev.rokbot.app.data.model.TranscriptEntry
import dev.rokbot.app.data.remote.HostHttpException
import dev.rokbot.app.data.repo.NormalizedChatItem
import dev.rokbot.app.data.repo.StreamFlushPacer
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.app.data.repo.lookupSectionCollapsed
import dev.rokbot.app.data.repo.mergeSectionCollapsed
import dev.rokbot.app.data.repo.parseNotificationTimestampMs
import dev.rokbot.app.data.repo.shouldCountUnreadNotification
import dev.rokbot.app.ui.chat.BotActivityPacingStateMachine
import dev.rokbot.app.ui.chat.VoiceMemoTranscriptCache
import dev.rokbot.app.ui.chat.VoiceMemoTranscriptState
import dev.rokbot.app.ui.chat.VoiceMemoTranscriptTarget
import dev.rokbot.app.ui.chat.mapTranscriptionFailure
import dev.rokbot.app.ui.chat.resolveInitialVoiceMemoTranscriptState
import dev.rokbot.app.ui.components.computeIrregularBlink
import dev.rokbot.design.tokens.DarkRokBotColors
import dev.rokbot.design.tokens.LightRokBotColors
import dev.rokbot.design.tokens.RokBotMotion
import dev.rokbot.design.tokens.RokBotRadius
import dev.rokbot.design.tokens.RokBotSize
import dev.rokbot.design.tokens.glassStroke
import dev.rokbot.design.tokens.glassSurface
import kotlinx.serialization.json.Json
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config
import java.io.FileNotFoundException

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class V10FixesUnitTest {

    @Test
    fun `design tokens match v10 radius, button size, shimmer period, and opaque glass specs`() {
        assertEquals(18.dp, RokBotRadius.card)
        assertEquals(40.dp, RokBotSize.circleButton)
        assertEquals(1250, RokBotMotion.shimmerPeriodMs)

        assertEquals(Color(0xFFFFFFFF), LightRokBotColors.glassSurface)
        assertEquals(DarkRokBotColors.surfaceElevated, DarkRokBotColors.glassSurface)
        assertEquals(LightRokBotColors.hairlineRing, LightRokBotColors.glassStroke)
        assertEquals(DarkRokBotColors.hairlineRing, DarkRokBotColors.glassStroke)
    }

    @Test
    fun `StreamFlushPacer adapts between 50ms and 500ms respecting duty cycle and relax weight`() {
        val pacer = StreamFlushPacer(
            minIntervalMs = 50L,
            maxIntervalMs = 500L,
            maxDutyCycle = 0.5,
            relaxWeight = 0.25
        )
        assertEquals(50L, pacer.currentIntervalMs)

        // Heavy flush (150ms) -> 150 / 0.5 = 300ms immediately
        assertEquals(300L, pacer.recordFlushDuration(150L))

        // Very heavy flush (600ms) -> clamped at 500ms
        assertEquals(500L, pacer.recordFlushDuration(600L))

        // Fast flush (4ms -> target 50ms) -> 500 + (50 - 500) * 0.25 = 387.5 -> 387ms
        val relaxed1 = pacer.recordFlushDuration(4L)
        assertTrue("Expected relaxed interval in 385..390, got $relaxed1", relaxed1 in 385L..390L)

        // Reset restores 50ms floor
        pacer.reset()
        assertEquals(50L, pacer.currentIntervalMs)
    }

    @Test
    fun `section collapse merge and lookup preserve in-memory toggles and default expanded`() {
        val inMemory = mapOf("read" to true, "bot_sec_1" to false)
        val fromDb = mapOf("unread" to true, "bot_sec_1" to true)

        val merged = mergeSectionCollapsed(inMemory, fromDb)
        assertTrue(lookupSectionCollapsed(merged, "READ"))
        assertTrue(lookupSectionCollapsed(merged, "read"))
        assertTrue(lookupSectionCollapsed(merged, "unread"))
        assertTrue(lookupSectionCollapsed(merged, "bot_sec_1"))
        assertFalse(lookupSectionCollapsed(merged, "pending"))
    }

    @Test
    fun `notification replay deduplicates by id and filters watermark timestamps`() {
        val existingIds = setOf("n-1", "n-2")
        val lastReadAt = 1_700_000_000_000L // 2023-11-14T22:13:20Z

        // Duplicate id -> ignored
        assertFalse(
            shouldCountUnreadNotification(
                NotificationItem(id = "n-1", createdAt = "2025-01-01T00:00:00Z"),
                existingIds,
                lastReadAt
            )
        )

        // Historical replay at or before watermark -> ignored
        val tsBefore = parseNotificationTimestampMs("2023-11-14T22:13:20Z")
        assertEquals(lastReadAt, tsBefore)
        assertFalse(
            shouldCountUnreadNotification(
                NotificationItem(id = "n-old", createdAt = "2023-11-14T22:13:19Z"),
                existingIds,
                lastReadAt
            )
        )
        assertFalse(
            shouldCountUnreadNotification(
                NotificationItem(id = "n-eq", createdAt = lastReadAt.toString()),
                existingIds,
                lastReadAt
            )
        )

        // Fresh notification after watermark -> counted
        assertTrue(
            shouldCountUnreadNotification(
                NotificationItem(id = "n-new", createdAt = "2024-01-01T00:00:00Z"),
                existingIds,
                lastReadAt
            )
        )
    }

    @Test
    fun `VoiceMemoTranscript state resolution, failure mapping, and voice_memo model normalization`() {
        val refWithTranscript = AttachmentRef(
            path = "/audio/memo1.m4a",
            mimeType = "audio/m4a",
            transcript = "Inline attachment transcript",
            durationMs = 12_000L,
            peaks = listOf(0.2f, 0.8f, 0.5f)
        )
        val readyInline = resolveInitialVoiceMemoTranscriptState(
            VoiceMemoTranscriptTarget(refWithTranscript, initialTranscript = null)
        )
        assertEquals(VoiceMemoTranscriptState.Ready("Inline attachment transcript"), readyInline)

        val refNoTranscript = AttachmentRef(path = "/audio/memo2.wav", mimeType = "audio/wav")
        assertEquals(
            VoiceMemoTranscriptState.Loading,
            resolveInitialVoiceMemoTranscriptState(VoiceMemoTranscriptTarget(refNoTranscript))
        )

        VoiceMemoTranscriptCache.put("a1:/audio/memo2.wav", "Cached speech")
        assertEquals(
            VoiceMemoTranscriptState.Ready("Cached speech"),
            resolveInitialVoiceMemoTranscriptState(
                VoiceMemoTranscriptTarget(refNoTranscript),
                cachedText = VoiceMemoTranscriptCache.get("a1:/audio/memo2.wav")
            )
        )

        assertEquals(VoiceMemoTranscriptState.Gone, mapTranscriptionFailure(HostHttpException(404, "Not found"), false))
        assertEquals(VoiceMemoTranscriptState.Gone, mapTranscriptionFailure(HostHttpException(410, "Gone"), false))
        assertEquals(VoiceMemoTranscriptState.Gone, mapTranscriptionFailure(FileNotFoundException("missing"), false))
        val failed = mapTranscriptionFailure(HostHttpException(500, "Server error"), false)
        assertTrue(failed is VoiceMemoTranscriptState.Failed)

        val json = Json { ignoreUnknownKeys = true }
        val entry = json.decodeFromString<TranscriptEntry>(
            """
            {
              "kind": "message",
              "id": "vm-1",
              "seq": 10,
              "role": "assistant",
              "content": "Hello voice memo",
              "voice_memo": true,
              "attachments": [
                {
                  "path": "/tmp/v.m4a",
                  "mime_type": "audio/m4a",
                  "duration_ms": 8400,
                  "peaks": [0.3, 0.9]
                }
              ]
            }
            """.trimIndent()
        )
        assertTrue(entry.voiceMemo)
        val normalized = TranscriptNormalizer.normalizeTranscript(listOf(entry))
        val bubble = normalized.single() as NormalizedChatItem.MessageBubble
        assertTrue(bubble.voiceMemo)
        assertEquals(8400L, bubble.attachments.single().resolvedDurationMs)
        assertEquals(listOf(0.3f, 0.9f), bubble.attachments.single().peaks)
    }

    @Test
    fun `BotActivityPacingStateMachine hides immediately on completion with zero celebrating row`() {
        val sm = BotActivityPacingStateMachine()
        val running = sm.step(
            BotActivityPacingStateMachine.Input(
                nowMs = 1_000L,
                isRunning = true,
                isComposing = false,
                hasStreamingEntry = false,
                tailUserFailed = false,
                hasPendingAction = false,
                hasTurnErrorTail = false,
                activeSubagentSpawning = false,
                activeToolName = "web_search",
                activeProgressStep = null,
                activeProgressPhase = null
            )
        )
        assertTrue(running.visible)

        val completed = sm.step(
            BotActivityPacingStateMachine.Input(
                nowMs = 2_000L,
                isRunning = false,
                isComposing = false,
                hasStreamingEntry = false,
                tailUserFailed = false,
                hasPendingAction = false,
                hasTurnErrorTail = false,
                activeSubagentSpawning = false,
                activeToolName = null,
                activeProgressStep = null,
                activeProgressPhase = null
            )
        )
        assertFalse(completed.visible)
    }

    @Test
    fun `computeIrregularBlink produces bounded asymmetric blink envelope`() {
        var maxBlink = 0f
        for (step in 0 until 200) {
            val b = computeIrregularBlink("bot-alpha", step / 200f)
            assertTrue(b in 0f..1f)
            if (b > maxBlink) maxBlink = b
        }
        assertTrue("Expected at least one blink peak > 0.5f, got $maxBlink", maxBlink > 0.5f)
    }
}
