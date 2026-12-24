package dev.rokbot.app.ui.components

import android.content.Context
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import android.view.HapticFeedbackConstants
import android.view.View
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalView
import dev.rokbot.nativeapp.Storage

/**
 * Layered tactile haptics for RokBot.
 *
 * Every preset respects the user's `haptics_enabled` preference (Settings -> 触感反馈) and degrades
 * gracefully across API levels:
 *  - API 29+: crisp predefined hardware effects via [Vibrator] + [VibrationEffect.createPredefined]
 *    prioritized over generic `performHapticFeedback` fallbacks.
 *  - API 30+: semantic `CONFIRM` / `REJECT` view constants.
 *  - API 27+: `TEXT_HANDLE_MOVE` for subtle selection ticks & arrivals.
 *  - API 23+: `CONTEXT_CLICK` detent for pressables.
 */
object RokBotHaptics {

    private const val PREF_KEY = "haptics_enabled"

    fun isEnabled(context: Context): Boolean =
        runCatching { Storage.getStringPref(context, PREF_KEY, "1") != "0" }.getOrDefault(true)

    /** Heavy click when a long-press is recognised (message overlay lift). */
    fun heavyClick(view: View) =
        play(view, predefined = EFFECT_HEAVY_CLICK, fallback = HapticFeedbackConstants.LONG_PRESS)

    fun longPressTrigger(view: View) = heavyClick(view)

    /** Light click for subtle taps, emoji pops, and menu selections. */
    fun lightClick(view: View) =
        play(view, predefined = EFFECT_CLICK, fallback = HapticFeedbackConstants.VIRTUAL_KEY)

    /** Crisp click for emoji reaction pops. */
    fun emojiPop(view: View) = lightClick(view)

    /** Click for selecting an item in a menu / action card. */
    fun menuSelect(view: View) =
        play(view, predefined = EFFECT_CLICK, fallback = HapticFeedbackConstants.CONTEXT_CLICK)

    /** Light tick for thresholds (swipe-to-quote), switch toggles and the bell. */
    fun tick(view: View) {
        val textHandleFallback = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            HapticFeedbackConstants.TEXT_HANDLE_MOVE
        } else {
            HapticFeedbackConstants.CLOCK_TICK
        }
        play(view, predefined = EFFECT_TICK, fallback = textHandleFallback)
    }

    fun selection(view: View) = tick(view)

    /** Detent for pressables using `HapticFeedbackConstants.CONTEXT_CLICK`. */
    fun detent(view: View) =
        play(view, predefined = EFFECT_TICK, fallback = HapticFeedbackConstants.CONTEXT_CLICK)

    fun lightTap(view: View) = lightClick(view)
    fun swipeThreshold(view: View) = tick(view)
    fun switchToggle(view: View) = tick(view)
    fun bellToggle(view: View) = tick(view)

    /** Subtle tactile arrival pulse when a new message lands while visible. */
    fun arrival(view: View, hapticFeedbackEnabled: Boolean = true) {
        if (!hapticFeedbackEnabled) return
        val ctx = view.context ?: return
        if (!isEnabled(ctx)) return
        val arrivalFallback = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            HapticFeedbackConstants.TEXT_HANDLE_MOVE
        } else {
            HapticFeedbackConstants.CLOCK_TICK
        }
        play(view, predefined = EFFECT_TICK, fallback = arrivalFallback)
    }

    /** Success confirmation (API 30+ CONFIRM, else predefined click / CONTEXT_CLICK). */
    fun confirm(view: View) {
        val ctx = view.context ?: return
        if (!isEnabled(ctx)) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            if (runCatching { view.performHapticFeedback(HapticFeedbackConstants.CONFIRM) }.getOrDefault(false)) {
                return
            }
        }
        play(view, predefined = EFFECT_CLICK, fallback = HapticFeedbackConstants.CONTEXT_CLICK)
    }

    /** Failure / destructive rejection (API 30+ REJECT, else predefined double click / LONG_PRESS). */
    fun reject(view: View) {
        val ctx = view.context ?: return
        if (!isEnabled(ctx)) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            if (runCatching { view.performHapticFeedback(HapticFeedbackConstants.REJECT) }.getOrDefault(false)) {
                return
            }
        }
        play(view, predefined = EFFECT_DOUBLE_CLICK, fallback = HapticFeedbackConstants.LONG_PRESS)
    }

    /** Destructive confirmation pulse (Sign Out / Remove / Delete). */
    fun destructiveConfirm(view: View) {
        val ctx = view.context ?: return
        if (!isEnabled(ctx)) return
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            if (runCatching { view.performHapticFeedback(HapticFeedbackConstants.REJECT) }.getOrDefault(false)) {
                return
            }
        }
        heavyClick(view)
    }

    // VibrationEffect.EFFECT_* constants (API 29); duplicated so call sites compile on minSdk 28.
    private const val EFFECT_CLICK = 0
    private const val EFFECT_DOUBLE_CLICK = 1
    private const val EFFECT_TICK = 2
    private const val EFFECT_HEAVY_CLICK = 5

    private fun play(view: View, predefined: Int, fallback: Int) {
        val ctx = view.context ?: return
        if (!isEnabled(ctx)) return
        // API 29+: prioritize hardware predefined effects over View.performHapticFeedback
        // because performHapticFeedback returns true even when swallowing crisp effects.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val vib = vibrator(ctx)
            if (vib != null && runCatching { vib.hasVibrator() }.getOrDefault(false)) {
                val vibrated = runCatching {
                    vib.vibrate(VibrationEffect.createPredefined(predefined))
                    true
                }.getOrDefault(false)
                if (vibrated) return
            }
        }
        runCatching { view.performHapticFeedback(fallback) }
    }

    @Suppress("DEPRECATION")
    private fun vibrator(ctx: Context): Vibrator? = runCatching {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            (ctx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
        } else {
            ctx.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
        }
    }.getOrNull()
}

/** Compose convenience: binds [RokBotHaptics] presets to the current host [View]. */
class BoundRokBotHaptics internal constructor(private val view: View) {
    fun heavyClick() = RokBotHaptics.heavyClick(view)
    fun lightClick() = RokBotHaptics.lightClick(view)
    fun longPressTrigger() = RokBotHaptics.longPressTrigger(view)
    fun emojiPop() = RokBotHaptics.emojiPop(view)
    fun menuSelect() = RokBotHaptics.menuSelect(view)
    fun tick() = RokBotHaptics.tick(view)
    fun selection() = RokBotHaptics.selection(view)
    fun detent() = RokBotHaptics.detent(view)
    fun arrival(hapticFeedbackEnabled: Boolean = true) = RokBotHaptics.arrival(view, hapticFeedbackEnabled)
    fun lightTap() = RokBotHaptics.lightTap(view)
    fun switchToggle() = RokBotHaptics.switchToggle(view)
    fun confirm() = RokBotHaptics.confirm(view)
    fun reject() = RokBotHaptics.reject(view)
    fun destructiveConfirm() = RokBotHaptics.destructiveConfirm(view)
}

@Composable
fun rememberRokBotHaptics(): BoundRokBotHaptics {
    val view = LocalView.current
    return remember(view) { BoundRokBotHaptics(view) }
}
