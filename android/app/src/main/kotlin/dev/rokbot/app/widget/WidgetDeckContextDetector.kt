package dev.rokbot.app.widget

import android.app.NotificationManager
import android.content.Context
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import java.util.Calendar

/**
 * Zero-permission, battery-friendly local context detector for smart widget ranking.
 *
 * - Headphones / Bluetooth audio connected -> `audio` (voice-friendly Bots)
 * - DND / Focus active during weekday work hours -> `work_focus` (coding / work Bots)
 * - Otherwise -> `default`
 */
object WidgetDeckContextDetector {
    // Numeric constants for API 31+/33+ BLE audio types so minSdk 28 builds cleanly without lint warnings.
    private const val TYPE_BLE_HEADSET_COMPAT = 26
    private const val TYPE_BLE_SPEAKER_COMPAT = 27
    private const val TYPE_BLE_BROADCAST_COMPAT = 30

    fun isExternalAudioOutputDeviceType(deviceType: Int): Boolean = when (deviceType) {
        AudioDeviceInfo.TYPE_WIRED_HEADSET,
        AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
        AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
        AudioDeviceInfo.TYPE_BLUETOOTH_A2DP,
        AudioDeviceInfo.TYPE_USB_HEADSET,
        AudioDeviceInfo.TYPE_HEARING_AID,
        TYPE_BLE_HEADSET_COMPAT,
        TYPE_BLE_SPEAKER_COMPAT,
        TYPE_BLE_BROADCAST_COMPAT -> true
        else -> false
    }

    fun resolveContext(
        hasExternalAudio: Boolean,
        isDndActive: Boolean,
        localHour: Int,
        isWeekday: Boolean
    ): String {
        if (hasExternalAudio) return "audio"
        if (isDndActive && isWeekday && localHour in 8..18) return "work_focus"
        return "default"
    }

    fun detectContext(context: Context, nowMs: Long = System.currentTimeMillis()): String {
        val hasExternalAudio = runCatching {
            val audioManager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            val outputs = audioManager?.getDevices(AudioManager.GET_DEVICES_OUTPUTS).orEmpty()
            outputs.any { isExternalAudioOutputDeviceType(it.type) }
        }.getOrDefault(false)

        val isDndActive = runCatching {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
            val filter = nm?.currentInterruptionFilter ?: NotificationManager.INTERRUPTION_FILTER_ALL
            filter == NotificationManager.INTERRUPTION_FILTER_PRIORITY ||
                filter == NotificationManager.INTERRUPTION_FILTER_ALARMS ||
                filter == NotificationManager.INTERRUPTION_FILTER_NONE
        }.getOrDefault(false)

        val cal = Calendar.getInstance().apply { timeInMillis = nowMs }
        val localHour = cal.get(Calendar.HOUR_OF_DAY)
        val dayOfWeek = cal.get(Calendar.DAY_OF_WEEK)
        val isWeekday = dayOfWeek in Calendar.MONDAY..Calendar.FRIDAY

        return resolveContext(
            hasExternalAudio = hasExternalAudio,
            isDndActive = isDndActive,
            localHour = localHour,
            isWeekday = isWeekday
        )
    }
}

/**
 * Listens for headphone / Bluetooth audio output route connect & disconnect events and triggers
 * a debounced widget deck refresh so voice-ready Bots surface automatically.
 */
class WidgetAudioRouteObserver(
    context: Context,
    private val onRouteChanged: () -> Unit
) {
    private val audioManager = context.applicationContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
    private val handler = Handler(Looper.getMainLooper())
    private val notifyRunnable = Runnable { onRouteChanged() }
    private var registered = false

    private val callback = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(addedDevices: Array<out AudioDeviceInfo>) {
            if (addedDevices.any { it.isSink && WidgetDeckContextDetector.isExternalAudioOutputDeviceType(it.type) }) {
                scheduleNotify()
            }
        }

        override fun onAudioDevicesRemoved(removedDevices: Array<out AudioDeviceInfo>) {
            if (removedDevices.any { it.isSink && WidgetDeckContextDetector.isExternalAudioOutputDeviceType(it.type) }) {
                scheduleNotify()
            }
        }
    }

    private fun scheduleNotify() {
        handler.removeCallbacks(notifyRunnable)
        handler.postDelayed(notifyRunnable, 600L)
    }

    fun start() {
        val am = audioManager ?: return
        if (registered) return
        runCatching {
            am.registerAudioDeviceCallback(callback, handler)
            registered = true
        }
    }

    fun stop() {
        handler.removeCallbacks(notifyRunnable)
        val am = audioManager ?: return
        if (!registered) return
        runCatching {
            am.unregisterAudioDeviceCallback(callback)
            registered = false
        }
    }
}
