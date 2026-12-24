package dev.rokbot.app

import android.view.View
import androidx.test.core.app.ApplicationProvider
import dev.rokbot.app.ui.components.RokBotHaptics
import dev.rokbot.app.ui.components.SheetSpring
import dev.rokbot.app.ui.components.SwipeSpring
import dev.rokbot.app.ui.components.TactileSpring
import dev.rokbot.app.ui.components.isBackSwipeHandlerEnabled
import dev.rokbot.app.ui.components.resolvePredictiveBackOffsetPx
import dev.rokbot.app.ui.components.rubberBand
import dev.rokbot.app.ui.components.shouldAcceptBackSwipeStart
import dev.rokbot.design.tokens.RokBotMotion
import org.junit.Assert.*
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class MotionAndGesturesTest {

    @Test
    fun `rubberBand tracks 1 to 1 within limit and resists asymptotically past limit`() {
        val limit = 100f
        assertEquals(0f, RokBotMotion.rubberBand(0f, limit), 0.001f)
        assertEquals(50f, RokBotMotion.rubberBand(50f, limit), 0.001f)
        assertEquals(-50f, RokBotMotion.rubberBand(-50f, limit), 0.001f)
        assertEquals(100f, RokBotMotion.rubberBand(100f, limit), 0.001f)
        assertEquals(-100f, RokBotMotion.rubberBand(-100f, limit), 0.001f)

        val over1 = RokBotMotion.rubberBand(150f, limit)
        val over2 = RokBotMotion.rubberBand(300f, limit)
        val over3 = RokBotMotion.rubberBand(1000f, limit)
        assertTrue("Over-drag must exceed limit without hard clamp", over1 > limit)
        assertTrue("Over-drag must stay strictly monotonic", over2 > over1 && over3 > over2)
        assertTrue("Over-drag must stay asymptotically bounded", over3 < limit * 1.65f)

        assertEquals(-over1, RokBotMotion.rubberBand(-150f, limit), 0.001f)
        assertEquals(0f, RokBotMotion.rubberBand(50f, 0f), 0.001f)
    }

    @Test
    fun `RokBotMotion springs match calibrated tactile damping and stiffness`() {
        assertEquals(0.78f, RokBotMotion.TactileSpring.dampingRatio, 0.001f)
        assertEquals(540f, RokBotMotion.TactileSpring.stiffness, 0.001f)

        assertEquals(0.86f, RokBotMotion.SheetSpring.dampingRatio, 0.001f)
        assertEquals(380f, RokBotMotion.SheetSpring.stiffness, 0.001f)

        assertEquals(0.80f, RokBotMotion.SwipeSpring.dampingRatio, 0.001f)
        assertEquals(420f, RokBotMotion.SwipeSpring.stiffness, 0.001f)
    }

    @Test
    fun `RokBotHaptics selection and lightTap execute safely on detached view`() {
        val view = View(ApplicationProvider.getApplicationContext())
        RokBotHaptics.selection(view)
        RokBotHaptics.lightTap(view)
    }

    @Test
    fun `RokBotBackSwipeContainer handler stays enabled during completion and prevents self-cancellation`() {
        // PredictiveBackHandler(enabled = ...) must never flip to false during isCompleting
        assertTrue(isBackSwipeHandlerEnabled(enabled = true, isLocked = false))
        assertFalse(isBackSwipeHandlerEnabled(enabled = false, isLocked = false))
        assertFalse(isBackSwipeHandlerEnabled(enabled = true, isLocked = true))

        // While completing, new edge gestures are ignored without tearing down PredictiveBackHandler
        assertTrue(shouldAcceptBackSwipeStart(enabled = true, isLocked = false, isCompleting = false, tableDragLocked = false))
        assertFalse(shouldAcceptBackSwipeStart(enabled = true, isLocked = false, isCompleting = true, tableDragLocked = false))
        assertFalse(shouldAcceptBackSwipeStart(enabled = true, isLocked = false, isCompleting = false, tableDragLocked = true))

        assertEquals(0f, resolvePredictiveBackOffsetPx(0f, 1000f), 0.01f)
        assertEquals(290f, resolvePredictiveBackOffsetPx(0.5f, 1000f), 0.01f)
        assertEquals(580f, resolvePredictiveBackOffsetPx(1.2f, 1000f), 0.01f)
    }
}
