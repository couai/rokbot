package dev.rokbot.app.live

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * Handles lightweight inline actions on Android 16 Live Update cards without launching the Activity.
 */
class LiveActivityActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        when (intent.action) {
            ACTION_DISMISS_APPROVAL -> {
                LiveActivityManager.cancelApproval(context)
            }
        }
    }

    companion object {
        const val ACTION_DISMISS_APPROVAL = "dev.rokbot.app.live.ACTION_DISMISS_APPROVAL"
    }
}
