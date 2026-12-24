package dev.rokbot.app.ui.components

import androidx.activity.compose.PredictiveBackHandler
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.SpringSpec
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.width
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.compositionLocalOf
import androidx.compose.runtime.derivedStateOf
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.input.pointer.util.VelocityTracker
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.dp
import dev.rokbot.app.ui.chat.LocalTableHorizontalDragLock
import dev.rokbot.app.ui.theme.RokBotPalette
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.abs
import kotlin.math.sqrt

val PaneEdgeSwipe = 24.dp
val BackSwipeCommitDistance = 64.dp
const val BackSwipeCommitVelocityDpPerSec = 500f

/**
 * Critically damped spring `{ mass = 1f, stiffness = 300f, damping = 34f }`
 * (`dampingRatio = c / (2 * sqrt(m * k)) = 34 / (2 * sqrt(300)) ≈ 0.9815`).
 */
val ChatCriticallyDampedSpring: SpringSpec<Float> = spring(
    dampingRatio = 34f / (2f * sqrt(300f)),
    stiffness = 300f
)

private val BackSwipeCommitSpring: SpringSpec<Float> = spring(
    dampingRatio = Spring.DampingRatioNoBouncy,
    stiffness = 1200f,
    visibilityThreshold = 12f
)

/**
 * Rubber-band curve past [limitDp]: `limit + sqrt(drag - limit) * 2` (in dp).
 */
fun chatRubberBandDp(dragDp: Float, limitDp: Float): Float {
    if (dragDp <= 0f) return 0f
    if (dragDp <= limitDp) return dragDp
    return limitDp + sqrt((dragDp - limitDp).coerceAtLeast(0f)) * 2f
}

/**
 * Underlying parallax offset fraction for interactive back swipe (`-30% -> 0%`).
 */
fun computeBackSwipeParallaxFraction(progress: Float): Float {
    val clamped = progress.coerceIn(0f, 1f)
    return -0.30f * (1f - clamped)
}

/**
 * Commit decision for interactive edge back swipe:
 * commits when dragged at least [commitDistancePx] (`64.dp`) or flung at >= [commitVelocityPxPerSec] (`500 dp/s`).
 */
fun shouldCommitBackSwipe(
    offsetPx: Float,
    velocityXPxPerSec: Float,
    commitDistancePx: Float,
    commitVelocityPxPerSec: Float
): Boolean = offsetPx >= commitDistancePx || velocityXPxPerSec >= commitVelocityPxPerSec

/** Maps Android system predictive-back progress `[0, 1]` into horizontal container translation px. */
internal fun resolvePredictiveBackOffsetPx(progress: Float, widthPx: Float): Float {
    val safeWidth = widthPx.coerceAtLeast(1f)
    return (progress.coerceIn(0f, 1f) * safeWidth * 0.58f).coerceIn(0f, safeWidth)
}

/**
 * Pure guard for whether a back-swipe container should accept a new edge drag or predictive gesture.
 * Notice `enabled` passed to Compose [PredictiveBackHandler] must NOT depend on transient
 * `isCompleting` so committing a back swipe never cancels its own completion coroutine.
 */
internal fun isBackSwipeHandlerEnabled(enabled: Boolean, isLocked: Boolean): Boolean =
    enabled && !isLocked

internal fun shouldAcceptBackSwipeStart(
    enabled: Boolean,
    isLocked: Boolean,
    isCompleting: Boolean,
    tableDragLocked: Boolean
): Boolean = enabled && !isLocked && !isCompleting && !tableDragLocked

@Stable
class BackSwipeLockState {
    var suppressed by mutableStateOf(false)
    var overlayLockCount by mutableIntStateOf(0)
    var activeProgress by mutableFloatStateOf(0f)
    val isLocked: Boolean get() = suppressed || overlayLockCount > 0
}

val LocalInsideBackSwipeContainer = staticCompositionLocalOf { false }
val LocalBackSwipeLock = compositionLocalOf<BackSwipeLockState?> { null }
val LocalIsBackSwipePreview = compositionLocalOf { false }
val LocalBackSwipeCompleting = compositionLocalOf { false }

/**
 * Acquires [LocalTableHorizontalDragLock] while the user drags horizontally inside a scrollable strip,
 * table, display math card, or pager so [RokBotBackSwipeContainer] yields cleanly.
 */
fun Modifier.holdBackSwipeWhileDragging(): Modifier = composed {
    val horizontalLock = LocalTableHorizontalDragLock.current
    var lockedHere by remember { mutableStateOf(false) }
    DisposableEffect(horizontalLock) {
        onDispose {
            if (lockedHere) {
                lockedHere = false
                horizontalLock?.value = false
            }
        }
    }
    this.pointerInput(horizontalLock) {
        if (horizontalLock == null) return@pointerInput
        val slop = viewConfiguration.touchSlop
        awaitPointerEventScope {
            while (true) {
                val down = awaitPointerEvent(PointerEventPass.Initial)
                val primary = down.changes.firstOrNull { it.pressed } ?: continue
                val start = primary.position
                try {
                    while (true) {
                        val ev = awaitPointerEvent(PointerEventPass.Initial)
                        val ch = ev.changes.firstOrNull { it.id == primary.id }
                        if (ch == null || !ch.pressed) {
                            break
                        }
                        val dx = abs(ch.position.x - start.x)
                        val dy = abs(ch.position.y - start.y)
                        if (!lockedHere && dx > slop * 0.45f && dx >= dy) {
                            lockedHere = true
                            horizontalLock.value = true
                        }
                    }
                } finally {
                    if (lockedHere) {
                        lockedHere = false
                        horizontalLock.value = false
                    }
                }
            }
        }
    }
}

/**
 * Interactive left-edge back swipe container:
 * - `24.dp` (`PaneEdgeSwipe`) left edge hitSlop
 * - `12.dp` horizontal activation threshold
 * - `64.dp` distance commit or `500 dp/s` velocity commit
 * - Live `-30% -> 0%` underlying parallax + `0.22f * (1 - progress)` dim scrim
 * - Android 14+ [PredictiveBackHandler] coordination
 * - Velocity-preserving critically damped settle spring `{ mass = 1f, stiffness = 300f, damping = 34f }`
 */
@Composable
fun RokBotBackSwipeContainer(
    onBack: () -> Unit,
    onNonInteractiveBack: (() -> Unit)? = null,
    enabled: Boolean = true,
    hapticsEnabled: Boolean = true,
    modifier: Modifier = Modifier,
    underlyingContent: (@Composable (parallaxOffsetPx: Float, progress: Float) -> Unit)? = null,
    content: @Composable () -> Unit
) {
    val colors = RokBotPalette
    val density = LocalDensity.current
    val view = LocalView.current
    val scope = rememberCoroutineScope()
    val lockState = remember { BackSwipeLockState() }
    val parentLock = LocalBackSwipeLock.current
    DisposableEffect(parentLock, enabled) {
        if (enabled && parentLock != null) {
            parentLock.overlayLockCount += 1
            onDispose {
                parentLock.overlayLockCount = (parentLock.overlayLockCount - 1).coerceAtLeast(0)
            }
        } else {
            onDispose {}
        }
    }
    val tableDragLock = LocalTableHorizontalDragLock.current ?: remember { mutableStateOf(false) }
    val currentOnBack by rememberUpdatedState(onBack)
    val currentOnNonInteractiveBack by rememberUpdatedState(onNonInteractiveBack)

    val edgeHitSlopPx = with(density) { PaneEdgeSwipe.toPx() }
    val activationPx = with(density) { 12.dp.toPx() }
    val verticalFailPx = with(density) { 12.dp.toPx() }
    val commitDistancePx = with(density) { BackSwipeCommitDistance.toPx() }
    val velocityCommitPxPerSec = with(density) { BackSwipeCommitVelocityDpPerSec.dp.toPx() }
    var dragOffsetPx by remember { mutableFloatStateOf(0f) }
    val containerWidthRef = remember { floatArrayOf(1f) }
    val settleAnim = remember { Animatable(0f, visibilityThreshold = 2f) }
    var settleJob by remember { mutableStateOf<Job?>(null) }
    var isCompleting by remember { mutableStateOf(false) }

    // IMPORTANT: Never include `isCompleting` here. If PredictiveBackHandler(enabled = ...)
    // flips to false while its own lambda is animating completion, Compose cancels the lambda's
    // coroutine with CancellationException before `currentOnBack()` runs and strands `isCompleting`.
    val handlerEnabled = isBackSwipeHandlerEnabled(enabled = enabled, isLocked = lockState.isLocked)

    fun commitInteractiveBack(initialVelocityPx: Float) {
        if (isCompleting) return
        isCompleting = true
        val widthPx = containerWidthRef[0].coerceAtLeast(1f)
        val startOffset = dragOffsetPx
        settleJob?.cancel()
        settleJob = scope.launch {
            var invokedBack = false
            try {
                settleAnim.snapTo(startOffset)
                val spec = if (initialVelocityPx > 1f) {
                    BackSwipeCommitSpring
                } else {
                    tween(durationMillis = 175, easing = FastOutSlowInEasing)
                }
                settleAnim.animateTo(
                    targetValue = widthPx,
                    animationSpec = spec,
                    initialVelocity = initialVelocityPx.coerceAtLeast(0f)
                ) {
                    dragOffsetPx = value
                    lockState.activeProgress = (value / widthPx).coerceIn(0f, 1f)
                }
                dragOffsetPx = widthPx
                lockState.activeProgress = 0f
                invokedBack = true
                currentOnBack()
                // If popBackStack() popped normally, this composable disposes during the delay.
                // If the route was not popped (e.g., already at root), recover cleanly instead of locking up.
                delay(250L)
                dragOffsetPx = 0f
                isCompleting = false
            } catch (ce: CancellationException) {
                if (!invokedBack) {
                    dragOffsetPx = 0f
                    isCompleting = false
                }
                throw ce
            } finally {
                lockState.activeProgress = 0f
                if (!invokedBack) {
                    dragOffsetPx = 0f
                    isCompleting = false
                }
            }
        }
    }

    fun cancelInteractiveBack(initialVelocityPx: Float = 0f) {
        val widthPx = containerWidthRef[0].coerceAtLeast(1f)
        val startOffset = dragOffsetPx
        settleJob?.cancel()
        settleJob = scope.launch {
            try {
                if (startOffset > 0.5f) {
                    settleAnim.snapTo(startOffset)
                    settleAnim.animateTo(
                        targetValue = 0f,
                        animationSpec = ChatCriticallyDampedSpring,
                        initialVelocity = initialVelocityPx
                    ) {
                        dragOffsetPx = value
                        lockState.activeProgress = (value / widthPx).coerceIn(0f, 1f)
                    }
                }
                dragOffsetPx = 0f
            } finally {
                lockState.activeProgress = 0f
            }
        }
    }

    PredictiveBackHandler(enabled = handlerEnabled) { progressFlow ->
        if (isCompleting) {
            progressFlow.collect { /* drain without restarting */ }
            return@PredictiveBackHandler
        }
        val widthPx = containerWidthRef[0].coerceAtLeast(1f)
        var receivedPredictiveEvent = false
        try {
            progressFlow.collect { backEvent ->
                if (isCompleting) return@collect
                receivedPredictiveEvent = true
                settleJob?.cancel()
                val targetOffset = resolvePredictiveBackOffsetPx(backEvent.progress, widthPx)
                dragOffsetPx = targetOffset
                lockState.activeProgress = (targetOffset / widthPx).coerceIn(0f, 1f)
            }
            if (isCompleting) return@PredictiveBackHandler
            if (receivedPredictiveEvent) {
                commitInteractiveBack(initialVelocityPx = 0f)
            } else {
                (currentOnNonInteractiveBack ?: currentOnBack).invoke()
            }
        } catch (_: CancellationException) {
            // Run spring-back on `scope` (never on this already-cancelled coroutine!).
            if (!isCompleting) {
                cancelInteractiveBack(initialVelocityPx = 0f)
            }
        }
    }

    CompositionLocalProvider(
        LocalInsideBackSwipeContainer provides true,
        LocalBackSwipeLock provides lockState,
        LocalTableHorizontalDragLock provides tableDragLock
    ) {
        val showUnderlyingLayers by remember {
            derivedStateOf { dragOffsetPx > 0.5f }
        }
        val shadowWidthPx = with(density) { 14.dp.toPx() }
        val edgeShadowBrush = remember {
            Brush.horizontalGradient(
                colors = listOf(Color.Transparent, Color.Black)
            )
        }
        Box(
            modifier = modifier
                .fillMaxSize()
                .clipToBounds()
                .onSizeChanged { containerWidthRef[0] = it.width.toFloat().coerceAtLeast(1f) }
                .pointerInput(
                    handlerEnabled,
                    edgeHitSlopPx,
                    activationPx,
                    verticalFailPx,
                    commitDistancePx,
                    velocityCommitPxPerSec,
                    hapticsEnabled
                ) {
                    if (!handlerEnabled) return@pointerInput
                    val widthPx = size.width.toFloat().coerceAtLeast(1f)
                    val distanceThresholdPx = commitDistancePx.coerceAtMost(widthPx * 0.60f)
                    awaitEachGesture {
                        val down = awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                        if (isCompleting) return@awaitEachGesture
                        if (down.position.x > edgeHitSlopPx) return@awaitEachGesture
                        if (!shouldAcceptBackSwipeStart(handlerEnabled, lockState.isLocked, isCompleting, tableDragLock.value)) {
                            return@awaitEachGesture
                        }

                        val velocityTracker = VelocityTracker()
                        var totalDx = 0f
                        var totalDy = 0f
                        var active = false
                        var detentFired = false

                        while (true) {
                            val event = awaitPointerEvent(PointerEventPass.Initial)
                            val change = event.changes.firstOrNull { it.id == down.id } ?: break
                            if (!change.pressed) break
                            if (tableDragLock.value) {
                                if (active) {
                                    cancelInteractiveBack(initialVelocityPx = 0f)
                                }
                                return@awaitEachGesture
                            }
                            val dx = change.position.x - change.previousPosition.x
                            val dy = change.position.y - change.previousPosition.y
                            if (!active) {
                                totalDx += dx
                                totalDy += dy
                                if (abs(totalDy) > verticalFailPx && abs(totalDy) >= abs(totalDx)) {
                                    return@awaitEachGesture
                                }
                                if (totalDx < -activationPx && abs(totalDx) > abs(totalDy)) {
                                    return@awaitEachGesture
                                }
                                if (totalDx >= activationPx && abs(totalDx) > abs(totalDy) * 1.35f) {
                                    active = true
                                    settleJob?.cancel()
                                    change.consume()
                                    velocityTracker.addPosition(change.uptimeMillis, change.position)
                                    val startOffset = (totalDx - activationPx).coerceAtLeast(0f)
                                    lockState.activeProgress = (startOffset / widthPx).coerceIn(0f, 1f)
                                    dragOffsetPx = startOffset
                                }
                            } else {
                                change.consume()
                                velocityTracker.addPosition(change.uptimeMillis, change.position)
                                val next = (dragOffsetPx + dx).coerceIn(0f, widthPx)
                                if (!detentFired && next >= distanceThresholdPx) {
                                    detentFired = true
                                    if (hapticsEnabled) RokBotHaptics.selection(view)
                                } else if (detentFired && next < distanceThresholdPx * 0.85f) {
                                    detentFired = false
                                }
                                lockState.activeProgress = (next / widthPx).coerceIn(0f, 1f)
                                dragOffsetPx = next
                            }
                        }

                        if (active) {
                            val vx = velocityTracker.calculateVelocity().x
                            velocityTracker.resetTracking()
                            val currentOffset = dragOffsetPx
                            val shouldCommit = shouldCommitBackSwipe(
                                offsetPx = currentOffset,
                                velocityXPxPerSec = vx,
                                commitDistancePx = distanceThresholdPx,
                                commitVelocityPxPerSec = velocityCommitPxPerSec
                            )
                            if (shouldCommit) {
                                commitInteractiveBack(initialVelocityPx = vx)
                            } else {
                                cancelInteractiveBack(initialVelocityPx = vx)
                            }
                        }
                    }
                }
        ) {
            if (showUnderlyingLayers) {
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .background(colors.bgPaper)
                        .graphicsLayer {
                            val widthPx = containerWidthRef[0].coerceAtLeast(1f)
                            val progress = (dragOffsetPx / widthPx).coerceIn(0f, 1f)
                            translationX = computeBackSwipeParallaxFraction(progress) * widthPx
                        }
                ) {
                    val currentProgress = (dragOffsetPx / containerWidthRef[0].coerceAtLeast(1f)).coerceIn(0f, 1f)
                    val currentParallaxPx = computeBackSwipeParallaxFraction(currentProgress) * containerWidthRef[0].coerceAtLeast(1f)
                    CompositionLocalProvider(
                        LocalIsBackSwipePreview provides true,
                        LocalBackSwipeCompleting provides isCompleting
                    ) {
                        underlyingContent?.invoke(currentParallaxPx, currentProgress)
                    }
                }
                Box(
                    modifier = Modifier
                        .fillMaxSize()
                        .graphicsLayer {
                            val widthPx = containerWidthRef[0].coerceAtLeast(1f)
                            val progress = (dragOffsetPx / widthPx).coerceIn(0f, 1f)
                            alpha = 0.22f * (1f - progress)
                        }
                        .background(Color.Black)
                )
            }

            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .graphicsLayer { translationX = dragOffsetPx }
            ) {
                content()
            }

            if (showUnderlyingLayers) {
                Box(
                    modifier = Modifier
                        .graphicsLayer {
                            val widthPx = containerWidthRef[0].coerceAtLeast(1f)
                            val progress = (dragOffsetPx / widthPx).coerceIn(0f, 1f)
                            translationX = dragOffsetPx - shadowWidthPx
                            alpha = 0.16f * (1f - progress)
                        }
                        .width(14.dp)
                        .fillMaxHeight()
                        .background(edgeShadowBrush)
                )
            }
        }
    }
}
