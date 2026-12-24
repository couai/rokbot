package dev.rokbot.app

import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import dev.rokbot.app.ui.chat.computeCenteredJumpScrollOffset
import dev.rokbot.app.ui.chat.shouldConsumeNavJump
import dev.rokbot.app.ui.components.BackSwipeCommitDistance
import dev.rokbot.app.ui.components.BackSwipeCommitVelocityDpPerSec
import dev.rokbot.app.ui.components.PaneEdgeSwipe
import dev.rokbot.app.ui.components.computeBackSwipeParallaxFraction
import dev.rokbot.app.ui.components.computeRokBotSwitchDragFraction
import dev.rokbot.app.ui.components.didSwitchCrossDetent
import dev.rokbot.app.ui.components.resolveSwitchDropState
import dev.rokbot.app.ui.components.shouldCommitBackSwipe
import dev.rokbot.app.ui.home.LeadingSwipeOutcome
import dev.rokbot.app.ui.home.SAND_MENU_SHRINK_OUT_MS
import dev.rokbot.app.ui.home.SAND_MENU_UNMOUNT_MS
import dev.rokbot.app.ui.home.computeCreateBotRestAvatarSizeDp
import dev.rokbot.app.ui.home.computeSandMenuOffset
import dev.rokbot.app.ui.home.interpolateSwipeIconScale
import dev.rokbot.app.ui.home.resolveLeadingSwipeOutcome
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class PhaseBParityUnitTest {

    @Test
    fun agentSwipeRow_snapDetentFullSwipeHysteresisAndIconScaleInterpolation() {
        val snapPx = 132f // ~44dp
        val fullPx = 600f // 60% of 1000px row
        val hysteresisPx = 72f // ~24dp

        // Below snap threshold and low velocity -> closes back to 0
        assertEquals(
            LeadingSwipeOutcome.CLOSE,
            resolveLeadingSwipeOutcome(
                dragPx = 80f,
                velocityXPxPerSec = 120f,
                leadingArmed = false,
                snapThresholdPx = snapPx,
                fullSwipeThresholdPx = fullPx,
                disarmHysteresisPx = hysteresisPx
            )
        )

        // Past ~44dp without hitting 60% -> snaps open to +78.dp resting detent
        assertEquals(
            LeadingSwipeOutcome.SNAP_OPEN,
            resolveLeadingSwipeOutcome(
                dragPx = 240f,
                velocityXPxPerSec = 100f,
                leadingArmed = false,
                snapThresholdPx = snapPx,
                fullSwipeThresholdPx = fullPx,
                disarmHysteresisPx = hysteresisPx
            )
        )

        // Armed and released inside disarm hysteresis band (>= fullPx - 24dp) -> auto-commits
        assertEquals(
            LeadingSwipeOutcome.FULL_COMMIT,
            resolveLeadingSwipeOutcome(
                dragPx = 560f,
                velocityXPxPerSec = 0f,
                leadingArmed = true,
                snapThresholdPx = snapPx,
                fullSwipeThresholdPx = fullPx,
                disarmHysteresisPx = hysteresisPx
            )
        )

        // Pulled back past disarm hysteresis (leadingArmed = false) -> snaps open instead of committing
        assertEquals(
            LeadingSwipeOutcome.SNAP_OPEN,
            resolveLeadingSwipeOutcome(
                dragPx = 500f,
                velocityXPxPerSec = 0f,
                leadingArmed = false,
                snapThresholdPx = snapPx,
                fullSwipeThresholdPx = fullPx,
                disarmHysteresisPx = hysteresisPx
            )
        )

        // Piecewise [0, 0.4, 1] -> [0.4, 0.86, 1.0] icon scale interpolation
        assertEquals(0.4f, interpolateSwipeIconScale(0f), 0.001f)
        assertEquals(0.63f, interpolateSwipeIconScale(0.2f), 0.001f)
        assertEquals(0.86f, interpolateSwipeIconScale(0.4f), 0.001f)
        assertEquals(0.93f, interpolateSwipeIconScale(0.7f), 0.001f)
        assertEquals(1.0f, interpolateSwipeIconScale(1.0f), 0.001f)
    }

    @Test
    fun androidSandMenuOverlay_safeAreaClampingHalfWidthAlignmentAndTiming() {
        assertEquals(160, SAND_MENU_SHRINK_OUT_MS)
        assertEquals(200L, SAND_MENU_UNMOUNT_MS)

        // Left-half anchor aligns menu start edge to anchorLocal.left and respects safeTopPx
        val (leftOffset, leftPlacedBelow) = computeSandMenuOffset(
            containerSize = IntSize(1080, 2200),
            anchorLocal = Rect(120f, 100f, 320f, 180f),
            menuSize = IntSize(420, 360),
            gapPx = 30f,
            edgeMarginPx = 36f,
            safeTopPx = 120f,
            safeBottomPx = 180f,
            alignByAnchorHalfWidth = true
        )
        assertTrue(leftPlacedBelow)
        assertEquals(IntOffset(120, 210), leftOffset)

        // Right-half anchor (e.g. '+' button) aligns menu end edge to anchorLocal.right, clamped by edgeMarginPx
        val (rightOffset, rightPlacedBelow) = computeSandMenuOffset(
            containerSize = IntSize(1080, 2200),
            anchorLocal = Rect(920f, 90f, 1030f, 200f),
            menuSize = IntSize(420, 360),
            gapPx = 30f,
            edgeMarginPx = 36f,
            safeTopPx = 120f,
            safeBottomPx = 180f,
            alignByAnchorHalfWidth = true
        )
        assertTrue(rightPlacedBelow)
        assertEquals(1030 - 420, rightOffset.x)
        assertEquals(230, rightOffset.y)

        // Clamped above IME/navigationBars safeBottomPx when flipped/near bottom
        val (imeClampedOffset, placedBelowNearIme) = computeSandMenuOffset(
            containerSize = IntSize(1080, 2200),
            anchorLocal = Rect(80f, 1100f, 400f, 1220f),
            menuSize = IntSize(420, 480),
            gapPx = 30f,
            edgeMarginPx = 36f,
            safeTopPx = 120f,
            safeBottomPx = 900f,
            alignByAnchorHalfWidth = true
        )
        assertFalse(placedBelowNearIme)
        assertEquals(80, imeClampedOffset.x)
        assertEquals(1100 - 30 - 480, imeClampedOffset.y)
    }

    @Test
    fun rokBotSwitch_dragFractionClampingDetentCrossingAndDropState() {
        val travelPx = 54f
        val f1 = computeRokBotSwitchDragFraction(0f, 24f, travelPx)
        assertEquals(24f / 54f, f1, 0.001f)
        assertFalse(didSwitchCrossDetent(0f, f1))
        assertFalse(resolveSwitchDropState(f1))

        val f2 = computeRokBotSwitchDragFraction(f1, 6f, travelPx) // 30/54 >= 0.5
        assertTrue(f2 >= 0.5f)
        assertTrue(didSwitchCrossDetent(f1, f2))
        assertTrue(resolveSwitchDropState(f2))

        // Dragging back below 0.5f fires detent again
        val f3 = computeRokBotSwitchDragFraction(f2, -10f, travelPx)
        assertTrue(f3 < 0.5f)
        assertTrue(didSwitchCrossDetent(f2, f3))
        assertFalse(resolveSwitchDropState(f3))

        // Clamped within [0f, 1f]
        assertEquals(1f, computeRokBotSwitchDragFraction(0.8f, 200f, travelPx), 0.001f)
        assertEquals(0f, computeRokBotSwitchDragFraction(0.2f, -200f, travelPx), 0.001f)
    }

    @Test
    fun backSwipeAndNavJumpToken_contractsMatchParity() {
        assertEquals(24.dp, PaneEdgeSwipe)
        assertEquals(64.dp, BackSwipeCommitDistance)
        assertEquals(500f, BackSwipeCommitVelocityDpPerSec, 0.001f)
        assertEquals(-0.30f, computeBackSwipeParallaxFraction(0f), 0.001f)
        assertEquals(-0.15f, computeBackSwipeParallaxFraction(0.5f), 0.001f)
        assertEquals(0f, computeBackSwipeParallaxFraction(1f), 0.001f)

        assertTrue(shouldCommitBackSwipe(offsetPx = 192f, velocityXPxPerSec = 0f, commitDistancePx = 192f, commitVelocityPxPerSec = 1500f))
        assertTrue(shouldCommitBackSwipe(offsetPx = 40f, velocityXPxPerSec = 1500f, commitDistancePx = 192f, commitVelocityPxPerSec = 1500f))
        assertFalse(shouldCommitBackSwipe(offsetPx = 100f, velocityXPxPerSec = 400f, commitDistancePx = 192f, commitVelocityPxPerSec = 1500f))

        // Nav jump route & token consumption
        val plainRoute = buildChatNavRoute("bot-1")
        assertEquals("chat/bot-1", plainRoute)
        val jumpRoute = buildChatNavRoute("bot-1", jumpEntryId = "entry 42", jumpToken = "tok-1")
        assertEquals("chat/bot-1?jumpEntryId=entry%2042&jumpToken=tok-1", jumpRoute)

        assertTrue(shouldConsumeNavJump("entry-42", "tok-1", null))
        assertFalse(shouldConsumeNavJump("entry-42", "tok-1", "tok-1"))
        assertTrue(shouldConsumeNavJump("entry-42", "tok-2", "tok-1"))
        assertFalse(shouldConsumeNavJump(null, "tok-1", null))

        // Centering target item in viewport before MessagePulse
        assertEquals(-400, computeCenteredJumpScrollOffset(viewportHeightPx = 1000, itemHeightPx = 200))
        assertEquals(0, computeCenteredJumpScrollOffset(viewportHeightPx = 100, itemHeightPx = 200))

        // CreateBotSheet dynamic restSize <= 168.dp
        assertEquals(168f, computeCreateBotRestAvatarSizeDp(700f), 0.001f)
        assertTrue(computeCreateBotRestAvatarSizeDp(520f) <= 168f)
        assertEquals(120f, computeCreateBotRestAvatarSizeDp(520f), 0.001f)
        assertEquals(96f, computeCreateBotRestAvatarSizeDp(400f), 0.001f)
    }
}
