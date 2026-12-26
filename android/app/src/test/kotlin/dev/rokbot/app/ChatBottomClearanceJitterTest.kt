package dev.rokbot.app

import dev.rokbot.app.ui.chat.ChatTranscriptLayoutRules
import dev.rokbot.app.ui.chat.FloatingSuggestionSwipeAction
import dev.rokbot.app.ui.chat.evaluateFloatingSuggestionSwipeDismiss
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ChatBottomClearanceJitterTest {

    @Test
    fun `bottom clearance and activity footer slot stay invariant and compact when suggestions float`() {
        val extraClearances = listOf(false, true).flatMap { overlay ->
            listOf(false, true).flatMap { sending ->
                listOf(false, true).map { activity ->
                    ChatTranscriptLayoutRules.computeExtraBottomClearanceDp(
                        hasFloatingOverlay = overlay,
                        isSendingOrReceiving = sending,
                        hasActivityIndicator = activity
                    )
                }
            }
        }
        assertEquals(1, extraClearances.toSet().size)
        val extraClearance = extraClearances.first()
        // Suggestions float out of flow, so extra clearance above dock stays minimal
        assertTrue(extraClearance in 4f..12f)

        // Bot running/waiting footer slot keeps constant height whether indicator is visible or hidden
        val hiddenActivityH = ChatTranscriptLayoutRules.computeActivityFooterSlotHeightDp(
            isMultiSelect = false,
            showActivityIndicator = false
        )
        val visibleActivityH = ChatTranscriptLayoutRules.computeActivityFooterSlotHeightDp(
            isMultiSelect = false,
            showActivityIndicator = true
        )
        assertEquals(hiddenActivityH, visibleActivityH)
        // Covers 28.dp LivingBotActivityRow avatar + vertical breathing room
        assertTrue(visibleActivityH in 32f..40f)

        // Multi-select collapses activity slot cleanly
        assertEquals(
            0f,
            ChatTranscriptLayoutRules.computeActivityFooterSlotHeightDp(
                isMultiSelect = true,
                showActivityIndicator = false
            )
        )

        // Total reservation above bottom_dock is recalculated for flow-occupying Bot status (compact & natural)
        // while still keeping the last message cleanly above the 28.dp floating suggestions bar (dockTop + 32.dp)
        val totalReserved = extraClearance + visibleActivityH
        assertEquals(ChatTranscriptLayoutRules.TOTAL_BOTTOM_RESERVED_DP, totalReserved)
        assertTrue("Last message must clear 32.dp floating pill top with breathing room", totalReserved >= 40f)
        assertTrue("Idle clearance must remain compact when suggestions float", totalReserved <= 48f)

        // Jump-to-bottom FAB lifts above floating suggestions when visible
        val fabIdle = ChatTranscriptLayoutRules.computeJumpFabBottomPaddingDp(70f, hasFloatingOverlay = false)
        val fabWithSuggestions = ChatTranscriptLayoutRules.computeJumpFabBottomPaddingDp(70f, hasFloatingOverlay = true)
        assertTrue(fabWithSuggestions - fabIdle >= 30f)
    }

    @Test
    fun `floating suggestion swipe-to-dismiss yields to taps and horizontal scroll and dismisses on clear down swipe`() {
        val slop = 16f
        val threshold = 48f

        // Small jitter / tap: never hijacks
        val tap = evaluateFloatingSuggestionSwipeDismiss(
            totalDxPx = 4f,
            totalDyPx = 8f,
            touchSlopPx = slop,
            dismissThresholdPx = threshold,
            released = false
        )
        assertEquals(FloatingSuggestionSwipeAction.NONE, tap.action)
        assertEquals(0f, tap.translationYPx)
        assertEquals(1f, tap.alpha)

        // Horizontal scroll on chips: yields completely
        val horiz = evaluateFloatingSuggestionSwipeDismiss(
            totalDxPx = 60f,
            totalDyPx = 22f,
            touchSlopPx = slop,
            dismissThresholdPx = threshold,
            released = false
        )
        assertEquals(FloatingSuggestionSwipeAction.NONE, horiz.action)

        // Upward drag: yields completely
        val up = evaluateFloatingSuggestionSwipeDismiss(
            totalDxPx = 2f,
            totalDyPx = -50f,
            touchSlopPx = slop,
            dismissThresholdPx = threshold,
            released = false
        )
        assertEquals(FloatingSuggestionSwipeAction.NONE, up.action)

        // Active downward drag tracks finger with alpha fade
        val dragging = evaluateFloatingSuggestionSwipeDismiss(
            totalDxPx = 5f,
            totalDyPx = 40f,
            touchSlopPx = slop,
            dismissThresholdPx = threshold,
            released = false
        )
        assertEquals(FloatingSuggestionSwipeAction.DRAGGING, dragging.action)
        assertTrue(dragging.translationYPx > 0f)
        assertTrue(dragging.alpha in 0.45f..0.99f)

        // Short release snaps back
        val cancelRelease = evaluateFloatingSuggestionSwipeDismiss(
            totalDxPx = 5f,
            totalDyPx = 40f,
            touchSlopPx = slop,
            dismissThresholdPx = threshold,
            released = true
        )
        assertEquals(FloatingSuggestionSwipeAction.NONE, cancelRelease.action)

        // Past-threshold release dismisses
        val dismissRelease = evaluateFloatingSuggestionSwipeDismiss(
            totalDxPx = 6f,
            totalDyPx = 80f,
            touchSlopPx = slop,
            dismissThresholdPx = threshold,
            released = true
        )
        assertEquals(FloatingSuggestionSwipeAction.DISMISS, dismissRelease.action)
        assertEquals(0f, dismissRelease.alpha)
    }
}
