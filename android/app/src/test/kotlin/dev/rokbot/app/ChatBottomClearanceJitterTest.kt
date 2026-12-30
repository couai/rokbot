package dev.rokbot.app

import dev.rokbot.app.ui.chat.ChatTranscriptLayoutRules
import dev.rokbot.app.ui.chat.FloatingSuggestionSwipeAction
import dev.rokbot.app.ui.chat.evaluateFloatingSuggestionChipSwipeRemove
import dev.rokbot.app.ui.chat.evaluateFloatingSuggestionSwipeDismiss
import dev.rokbot.app.ui.chat.evaluateSuggestionRowSwipeRemove
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
        // Desktop-parity fixed bottom reservation clears the 36.dp floating suggestions strip with breathing room
        assertEquals(44f, extraClearance)
        assertTrue("Last message must clear 36.dp floating strip with breathing room", extraClearance in 40f..48f)

        // Idle bot consumes 0.dp so total idle reservation stays compact (44.dp total)
        val hiddenActivityH = ChatTranscriptLayoutRules.computeActivityFooterSlotHeightDp(
            isMultiSelect = false,
            showActivityIndicator = false
        )
        assertEquals(0f, hiddenActivityH)

        // Active living Bot row occupies its natural 36.dp flow height above the suggestions clearance
        val visibleActivityH = ChatTranscriptLayoutRules.computeActivityFooterSlotHeightDp(
            isMultiSelect = false,
            showActivityIndicator = true
        )
        assertEquals(ChatTranscriptLayoutRules.ACTIVITY_STATUS_SLOT_HEIGHT_DP, visibleActivityH)
        assertTrue(visibleActivityH in 32f..40f)

        // Multi-select collapses activity slot cleanly even if active
        assertEquals(
            0f,
            ChatTranscriptLayoutRules.computeActivityFooterSlotHeightDp(
                isMultiSelect = true,
                showActivityIndicator = true
            )
        )

        // Total idle reservation equals fixed suggestions clearance
        val totalIdleReserved = extraClearance + hiddenActivityH
        assertEquals(ChatTranscriptLayoutRules.TOTAL_BOTTOM_RESERVED_DP, totalIdleReserved)
        assertEquals(44f, totalIdleReserved)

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

    @Test
    fun `suggestion row left swipe removes individual option while yielding to vertical scroll and right swipe`() {
        val slop = 12f
        val threshold = 48f

        val vertical = evaluateSuggestionRowSwipeRemove(
            totalDxPx = -20f,
            totalDyPx = 40f,
            touchSlopPx = slop,
            removeThresholdPx = threshold,
            released = true
        )
        assertEquals(FloatingSuggestionSwipeAction.NONE, vertical.action)

        val right = evaluateSuggestionRowSwipeRemove(
            totalDxPx = 60f,
            totalDyPx = 2f,
            touchSlopPx = slop,
            removeThresholdPx = threshold,
            released = true
        )
        assertEquals(FloatingSuggestionSwipeAction.NONE, right.action)

        val dragging = evaluateSuggestionRowSwipeRemove(
            totalDxPx = -40f,
            totalDyPx = 4f,
            touchSlopPx = slop,
            removeThresholdPx = threshold,
            released = false
        )
        assertEquals(FloatingSuggestionSwipeAction.DRAGGING, dragging.action)
        assertTrue(dragging.translationXPx < 0f)
        assertTrue(dragging.alpha in 0.35f..0.99f)

        val remove = evaluateSuggestionRowSwipeRemove(
            totalDxPx = -75f,
            totalDyPx = 4f,
            touchSlopPx = slop,
            removeThresholdPx = threshold,
            released = true
        )
        assertEquals(FloatingSuggestionSwipeAction.DISMISS, remove.action)
        assertEquals(0f, remove.alpha)
    }

    @Test
    fun `floating suggestion strip chip upward swipe removes chip while yielding to horizontal scroll`() {
        val slop = 12f
        val threshold = 48f

        val horiz = evaluateFloatingSuggestionChipSwipeRemove(
            totalDxPx = 42f,
            totalDyPx = -20f,
            touchSlopPx = slop,
            dismissThresholdPx = threshold,
            released = true
        )
        assertEquals(FloatingSuggestionSwipeAction.NONE, horiz.action)

        val downward = evaluateFloatingSuggestionChipSwipeRemove(
            totalDxPx = 2f,
            totalDyPx = 60f,
            touchSlopPx = slop,
            dismissThresholdPx = threshold,
            released = true
        )
        assertEquals(FloatingSuggestionSwipeAction.NONE, downward.action)

        val dragging = evaluateFloatingSuggestionChipSwipeRemove(
            totalDxPx = 2f,
            totalDyPx = -36f,
            touchSlopPx = slop,
            dismissThresholdPx = threshold,
            released = false
        )
        assertEquals(FloatingSuggestionSwipeAction.DRAGGING, dragging.action)
        assertTrue(dragging.translationYPx < 0f)
        assertTrue(dragging.alpha in 0.25f..0.99f)

        val remove = evaluateFloatingSuggestionChipSwipeRemove(
            totalDxPx = 3f,
            totalDyPx = -76f,
            touchSlopPx = slop,
            dismissThresholdPx = threshold,
            released = true
        )
        assertEquals(FloatingSuggestionSwipeAction.DISMISS, remove.action)
        assertEquals(0f, remove.alpha)
    }

    @Test
    fun `forward list jump-to-bottom threshold handles tail anchor, tall final item, and item count`() {
        // Cannot scroll forward -> always hidden
        assertFalse(
            ChatTranscriptLayoutRules.isForwardListScrolledPastBottomThreshold(
                canScrollForward = false,
                totalItemsCount = 12,
                lastVisibleIndex = 11,
                lastVisibleBottomOffset = 900,
                viewportEndContentOffset = 900,
                averageVisibleItemSizePx = 120f,
                thresholdPx = 320f,
                hasTailAnchor = true
            )
        )

        // Only 1dp tail anchor below viewport with small hidden tail -> must stay hidden
        assertFalse(
            ChatTranscriptLayoutRules.isForwardListScrolledPastBottomThreshold(
                canScrollForward = true,
                totalItemsCount = 12, // 0..10 content, 11 tail anchor
                lastVisibleIndex = 10,
                lastVisibleBottomOffset = 910,
                viewportEndContentOffset = 900,
                averageVisibleItemSizePx = 120f,
                thresholdPx = 320f,
                hasTailAnchor = true
            )
        )

        // Tall last content item protruding past threshold -> shown
        assertTrue(
            ChatTranscriptLayoutRules.isForwardListScrolledPastBottomThreshold(
                canScrollForward = true,
                totalItemsCount = 12,
                lastVisibleIndex = 10,
                lastVisibleBottomOffset = 1250,
                viewportEndContentOffset = 900,
                averageVisibleItemSizePx = 120f,
                thresholdPx = 320f,
                hasTailAnchor = true
            )
        )

        // 3 or more content items below viewport -> always shown
        assertTrue(
            ChatTranscriptLayoutRules.isForwardListScrolledPastBottomThreshold(
                canScrollForward = true,
                totalItemsCount = 12, // lastContentIndex = 10; 10 - 7 = 3
                lastVisibleIndex = 7,
                lastVisibleBottomOffset = 900,
                viewportEndContentOffset = 900,
                averageVisibleItemSizePx = 50f,
                thresholdPx = 320f,
                hasTailAnchor = true
            )
        )

        // 1 content item below viewport: below vs above threshold
        assertFalse(
            ChatTranscriptLayoutRules.isForwardListScrolledPastBottomThreshold(
                canScrollForward = true,
                totalItemsCount = 12, // lastContentIndex = 10; 10 - 9 = 1
                lastVisibleIndex = 9,
                lastVisibleBottomOffset = 950,
                viewportEndContentOffset = 900,
                averageVisibleItemSizePx = 120f, // 120 + 50 = 170 < 320
                thresholdPx = 320f,
                hasTailAnchor = true
            )
        )
        assertTrue(
            ChatTranscriptLayoutRules.isForwardListScrolledPastBottomThreshold(
                canScrollForward = true,
                totalItemsCount = 12,
                lastVisibleIndex = 9,
                lastVisibleBottomOffset = 1060,
                viewportEndContentOffset = 900,
                averageVisibleItemSizePx = 180f, // 180 + 160 = 340 >= 320
                thresholdPx = 320f,
                hasTailAnchor = true
            )
        )
    }
}
