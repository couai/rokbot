package dev.rokbot.app.widget

import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import androidx.glance.appwidget.updateAll
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import dev.rokbot.app.RokBotApp
import dev.rokbot.app.RokBotStatusWidgetProvider
import dev.rokbot.nativeapp.Storage
import java.util.TimeZone
import java.util.concurrent.TimeUnit

/**
 * Background worker that refreshes RokBot's smart home-screen widget deck even when the app
 * process has been killed, applying audio/focus context and gentle idle rotation.
 */
class WidgetDeckRefreshWorker(
    appContext: Context,
    params: WorkerParameters
) : CoroutineWorker(appContext, params) {

    override suspend fun doWork(): Result {
        val ctx = applicationContext
        val isPaired = runCatching { Storage.isPaired(ctx) }.getOrDefault(false)
        if (!isPaired) {
            WidgetDeckStore.resetRotation(ctx)
            WidgetDeckStore.save(ctx, WidgetDeckSnapshot.unpaired())
            WidgetDeckRefreshScheduler.cancelAll(ctx)
            runCatching { RokBotSmartWidget().updateAll(ctx) }
            runCatching { RokBotStatusWidgetProvider.requestRefresh(ctx) }
            return Result.success()
        }

        val isPeriodic = inputData.getString(KEY_REASON) == REASON_PERIODIC
        val detectedContext = WidgetDeckContextDetector.detectContext(ctx)
        val timeZoneId = TimeZone.getDefault().id
        val remoteDeck = runCatching {
            RokBotApp.instance.apiService.getWidgetDeck(
                timeZone = timeZoneId,
                context = detectedContext
            )
        }.getOrNull()

        if (remoteDeck != null && remoteDeck.items.isNotEmpty()) {
            WidgetDeckStore.applyAndSaveFreshDeck(
                context = ctx,
                fresh = remoteDeck.copy(isPaired = true),
                allowAdvanceRotation = isPeriodic
            )
        } else if (isPeriodic) {
            val fallback = WidgetDeckStore.loadOrBuildFallback(ctx)
            if (fallback.isPaired && fallback.items.size >= 2) {
                WidgetDeckStore.applyAndSaveFreshDeck(
                    context = ctx,
                    fresh = fallback,
                    allowAdvanceRotation = true
                )
            }
        }

        runCatching { RokBotSmartWidget().updateAll(ctx) }
        runCatching { RokBotStatusWidgetProvider.requestRefresh(ctx) }
        return Result.success()
    }

    companion object {
        const val KEY_REASON = "reason"
        const val REASON_PERIODIC = "periodic"
    }
}

object WidgetDeckRefreshScheduler {
    private const val UNIQUE_PERIODIC_WORK = "rokbot_widget_deck_periodic"
    private const val UNIQUE_IMMEDIATE_WORK = "rokbot_widget_deck_immediate"

    @JvmStatic
    fun hasPlacedSmartWidgets(context: Context): Boolean = runCatching {
        val manager = AppWidgetManager.getInstance(context) ?: return@runCatching false
        val ids = manager.getAppWidgetIds(ComponentName(context, RokBotSmartWidgetReceiver::class.java))
        ids != null && ids.isNotEmpty()
    }.getOrDefault(false)

    @JvmStatic
    fun ensurePeriodicScheduled(context: Context) {
        val appCtx = context.applicationContext ?: context
        runCatching {
            val isPaired = Storage.isPaired(appCtx)
            if (!isPaired) {
                cancelAll(appCtx)
                return@runCatching
            }
            if (!hasPlacedSmartWidgets(appCtx)) {
                return@runCatching
            }
            val data = Data.Builder()
                .putString(WidgetDeckRefreshWorker.KEY_REASON, WidgetDeckRefreshWorker.REASON_PERIODIC)
                .build()
            val req = PeriodicWorkRequestBuilder<WidgetDeckRefreshWorker>(15L, TimeUnit.MINUTES)
                .setInputData(data)
                .build()
            WorkManager.getInstance(appCtx).enqueueUniquePeriodicWork(
                UNIQUE_PERIODIC_WORK,
                ExistingPeriodicWorkPolicy.KEEP,
                req
            )
        }
    }

    @JvmStatic
    fun enqueueImmediateRefresh(context: Context, reason: String) {
        val appCtx = context.applicationContext ?: context
        runCatching {
            if (!Storage.isPaired(appCtx) || !hasPlacedSmartWidgets(appCtx)) {
                return@runCatching
            }
            val data = Data.Builder()
                .putString(WidgetDeckRefreshWorker.KEY_REASON, reason)
                .build()
            val req = OneTimeWorkRequestBuilder<WidgetDeckRefreshWorker>()
                .setInputData(data)
                .build()
            WorkManager.getInstance(appCtx).enqueueUniqueWork(
                UNIQUE_IMMEDIATE_WORK,
                ExistingWorkPolicy.REPLACE,
                req
            )
        }
    }

    @JvmStatic
    fun cancelAll(context: Context) {
        val appCtx = context.applicationContext ?: context
        runCatching {
            val wm = WorkManager.getInstance(appCtx)
            wm.cancelUniqueWork(UNIQUE_PERIODIC_WORK)
            wm.cancelUniqueWork(UNIQUE_IMMEDIATE_WORK)
        }
    }
}
