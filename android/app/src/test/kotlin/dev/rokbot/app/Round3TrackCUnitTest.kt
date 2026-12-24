package dev.rokbot.app

import dev.rokbot.app.ui.chat.VoiceMemoPlaybackRegistry
import dev.rokbot.app.ui.chat.formatCodeWithLineNumbers
import dev.rokbot.app.ui.chat.resolveActiveKaraokeIndex
import dev.rokbot.app.ui.chat.segmentTranscriptForKaraoke
import dev.rokbot.app.ui.home.BuiltInBotPersonaPresets
import dev.rokbot.app.ui.home.LeadingSwipeOutcome
import dev.rokbot.app.ui.home.interpolateSwipeIconScale
import dev.rokbot.app.ui.home.resolveLeadingSwipeOutcome
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class Round3TrackCUnitTest {

    @Test
    fun `HomeScreen swipe math handles leading full commit, snap open, close, and icon scale interpolation`() {
        assertEquals(
            LeadingSwipeOutcome.FULL_COMMIT,
            resolveLeadingSwipeOutcome(
                dragPx = 170f,
                velocityXPxPerSec = 100f,
                leadingArmed = true,
                snapThresholdPx = 80f,
                fullSwipeThresholdPx = 176f,
                disarmHysteresisPx = 14f
            )
        )
        assertEquals(
            LeadingSwipeOutcome.SNAP_OPEN,
            resolveLeadingSwipeOutcome(
                dragPx = 90f,
                velocityXPxPerSec = 100f,
                leadingArmed = false,
                snapThresholdPx = 80f,
                fullSwipeThresholdPx = 176f,
                disarmHysteresisPx = 14f
            )
        )
        assertEquals(
            LeadingSwipeOutcome.SNAP_OPEN,
            resolveLeadingSwipeOutcome(
                dragPx = 40f,
                velocityXPxPerSec = 600f,
                leadingArmed = false,
                snapThresholdPx = 80f,
                fullSwipeThresholdPx = 176f,
                disarmHysteresisPx = 14f
            )
        )
        assertEquals(
            LeadingSwipeOutcome.CLOSE,
            resolveLeadingSwipeOutcome(
                dragPx = 20f,
                velocityXPxPerSec = 50f,
                leadingArmed = false,
                snapThresholdPx = 80f,
                fullSwipeThresholdPx = 176f,
                disarmHysteresisPx = 14f
            )
        )

        assertEquals(0.4f, interpolateSwipeIconScale(0f), 0.001f)
        assertEquals(0.86f, interpolateSwipeIconScale(0.4f), 0.001f)
        assertEquals(1.0f, interpolateSwipeIconScale(1f), 0.001f)
    }

    @Test
    fun `CreateBotSheet exposes all 4 built-in persona presets with instructions`() {
        val ids = BuiltInBotPersonaPresets.map { it.id }
        assertEquals(listOf("general", "code-review", "writing", "research"), ids)
        BuiltInBotPersonaPresets.forEach { preset ->
            assertTrue(preset.title.isNotBlank())
            assertTrue(preset.instructions.isNotBlank())
            assertTrue(preset.shape.isNotBlank())
            assertTrue(preset.colorId.isNotBlank())
        }
    }

    @Test
    fun `CJK karaoke segmentation and VoiceMemoPlaybackRegistry coordinate playback and tap-to-seek`() {
        val segs = segmentTranscriptForKaraoke("你好 world")
        assertEquals(listOf("你", "好", "world"), segs.map { it.text })
        assertEquals(0f, segs.first().startFraction, 0.001f)
        assertEquals(1f, segs.last().endFraction, 0.001f)

        assertEquals(0, resolveActiveKaraokeIndex(segs, 0.05f))
        assertEquals(1, resolveActiveKaraokeIndex(segs, 0.25f))
        assertEquals(2, resolveActiveKaraokeIndex(segs, 0.75f))
        assertEquals(0, resolveActiveKaraokeIndex(segs, Float.NaN))
        assertEquals(0, resolveActiveKaraokeIndex(segs, Float.POSITIVE_INFINITY))

        var soughtTo = -1L
        val handler: (Long) -> Unit = { soughtTo = it }
        val otherHandler: (Long) -> Unit = { }
        VoiceMemoPlaybackRegistry.register("bot-1:memo.m4a", handler)
        VoiceMemoPlaybackRegistry.register("bot-2:other.m4a", otherHandler)
        VoiceMemoPlaybackRegistry.updateState("bot-1:memo.m4a", isPlaying = true, positionMs = 1200L, durationMs = 5000L)
        assertEquals("bot-1:memo.m4a", VoiceMemoPlaybackRegistry.snapshot.value.activeKey)

        // Inactive memo emitting isPlaying=false must NOT clobber currently playing memo
        VoiceMemoPlaybackRegistry.updateState("bot-2:other.m4a", isPlaying = false, positionMs = 0L, durationMs = 3000L)
        assertEquals("bot-1:memo.m4a", VoiceMemoPlaybackRegistry.snapshot.value.activeKey)
        assertTrue(VoiceMemoPlaybackRegistry.snapshot.value.isPlaying)

        assertTrue(VoiceMemoPlaybackRegistry.seekTo("bot-1:memo.m4a", 3400L))
        assertEquals(3400L, soughtTo)
        assertEquals(3400L, VoiceMemoPlaybackRegistry.snapshot.value.positionMs)

        assertFalse(VoiceMemoPlaybackRegistry.seekTo("other-bot:missing.m4a", 500L))

        VoiceMemoPlaybackRegistry.unregister("bot-2:other.m4a", otherHandler)
        VoiceMemoPlaybackRegistry.unregister("bot-1:memo.m4a", handler)
        assertNull(VoiceMemoPlaybackRegistry.snapshot.value.activeKey)
    }

    @Test
    fun `formatCodeWithLineNumbers prepends aligned line numbers`() {
        val formatted = formatCodeWithLineNumbers("val a = 1\nval b = 2")
        assertEquals(" 1 | val a = 1\n 2 | val b = 2", formatted)
    }
}
