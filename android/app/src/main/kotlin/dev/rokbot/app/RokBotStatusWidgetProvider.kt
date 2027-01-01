package dev.rokbot.app

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.view.View
import android.widget.RemoteViews
import dev.rokbot.app.data.local.ColdStartRosterCache
import dev.rokbot.app.data.local.HostKeyHelper
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.repo.HomeGroupKey
import dev.rokbot.app.data.repo.TranscriptNormalizer
import dev.rokbot.nativeapp.Localize
import dev.rokbot.nativeapp.NotificationService
import dev.rokbot.nativeapp.Storage

/**
 * Home Screen AppWidget displaying Main Bot & active Bots status with quick Open Chat and Voice Call launch.
 */
class RokBotStatusWidgetProvider : AppWidgetProvider() {

    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray
    ) {
        updateWidgets(context, appWidgetManager, appWidgetIds)
    }

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        if (intent.action == ACTION_REFRESH_WIDGET) {
            val manager = AppWidgetManager.getInstance(context) ?: return
            val ids = manager.getAppWidgetIds(ComponentName(context, RokBotStatusWidgetProvider::class.java))
            if (ids.isNotEmpty()) {
                updateWidgets(context, manager, ids)
            }
        }
    }

    companion object {
        const val ACTION_REFRESH_WIDGET = "dev.rokbot.app.ACTION_REFRESH_STATUS_WIDGET"
        const val EXTRA_START_VOICE_CALL = "extra_start_voice_call"

        fun requestRefresh(context: Context) {
            runCatching {
                val manager = AppWidgetManager.getInstance(context) ?: return
                val ids = manager.getAppWidgetIds(ComponentName(context, RokBotStatusWidgetProvider::class.java))
                if (ids.isNotEmpty()) {
                    updateWidgets(context, manager, ids)
                }
            }
        }

        internal data class WidgetStatusSummary(
            val primaryAgentId: String?,
            val title: String,
            val statusLine: String,
            val previewLine: String,
            val badgeText: String?,
            val openLabel: String,
            val voiceLabel: String
        )

        internal fun buildSummary(
            context: Context,
            agents: List<AgentSummary>,
            isPaired: Boolean
        ): WidgetStatusSummary {
            val isZh = runCatching { Localize.isChinese(context) }.getOrDefault(false)
            if (!isPaired) {
                return WidgetStatusSummary(
                    primaryAgentId = null,
                    title = "RokBot",
                    statusLine = if (isZh) "未连接 Host" else "Not connected",
                    previewLine = if (isZh) "轻触打开 RokBot 并登录主机" else "Tap to open RokBot and sign in",
                    badgeText = null,
                    openLabel = if (isZh) "登录" else "Sign in",
                    voiceLabel = if (isZh) "打开" else "Open"
                )
            }

            val visible = agents.filter { !it.isHiddenFromSidebar }
            val primaryBot = visible.firstOrNull { TranscriptNormalizer.classifyGroup(it) == HomeGroupKey.PENDING }
                ?: visible.firstOrNull { TranscriptNormalizer.classifyGroup(it) == HomeGroupKey.RUNNING }
                ?: visible.firstOrNull { it.id.equals("main", ignoreCase = true) }
                ?: visible.firstOrNull()
            val runningCount = visible.count { TranscriptNormalizer.classifyGroup(it) == HomeGroupKey.RUNNING }
            val unreadCount = visible.count { TranscriptNormalizer.classifyGroup(it) == HomeGroupKey.UNREAD }
            val attentionCount = visible.count { TranscriptNormalizer.classifyGroup(it) == HomeGroupKey.PENDING }

            val title = primaryBot?.name?.ifBlank { primaryBot.id } ?: "RokBot"
            val statusLine = buildString {
                if (visible.isEmpty()) {
                    append(if (isZh) "暂无活跃 Bot" else "No active Bots")
                } else {
                    append(if (isZh) "${visible.size} 个 Bot" else "${visible.size} Bots")
                    if (runningCount > 0) {
                        append(" · ")
                        append(if (isZh) "$runningCount 运行中" else "$runningCount active")
                    }
                    if (attentionCount > 0) {
                        append(" · ")
                        append(if (isZh) "$attentionCount 待处理" else "$attentionCount attention")
                    }
                }
            }
            val preview = if (primaryBot != null && TranscriptNormalizer.classifyGroup(primaryBot) == HomeGroupKey.RUNNING) {
                val (hl, dt) = dev.rokbot.app.live.TaskDescriptionFormatter.formatProgressHeadlineAndDetail(
                    progress = primaryBot.activeProgress,
                    fallbackUserTask = null,
                    isRunning = primaryBot.isRunning || primaryBot.isComposingMessage,
                    isZh = isZh
                )
                if (dt != null && hl.length <= 30 && dt.length <= 30) "$hl · $dt" else hl
            } else {
                primaryBot?.lastMessagePreview
                    ?.takeIf { it.isNotBlank() }
                    ?.let { TranscriptNormalizer.stripMarkdownForPreview(it) }
                    ?.takeIf { it.isNotBlank() }
                    ?: if (isZh) "点按打开对话或直接发起语音通话" else "Tap to open chat or start voice call"
            }

            val badge = when {
                attentionCount > 0 -> if (isZh) "$attentionCount 待处理" else "$attentionCount!"
                unreadCount > 0 -> if (isZh) "$unreadCount 未读" else "$unreadCount new"
                runningCount > 0 -> if (isZh) "处理中" else "LIVE"
                else -> null
            }

            return WidgetStatusSummary(
                primaryAgentId = primaryBot?.id,
                title = title,
                statusLine = statusLine,
                previewLine = preview,
                badgeText = badge,
                openLabel = if (isZh) "打开对话" else "Open Chat",
                voiceLabel = if (isZh) "语音通话" else "Voice Call"
            )
        }

        private fun updateWidgets(
            context: Context,
            appWidgetManager: AppWidgetManager,
            appWidgetIds: IntArray
        ) {
            val isPaired = runCatching { Storage.isPaired(context) }.getOrDefault(false)
            val agents = if (isPaired) {
                val userKey = runCatching {
                    Storage.getAccountUserId(context)?.takeIf { it.isNotBlank() }
                        ?: Storage.getAccountUsername(context)?.takeIf { it.isNotBlank() }
                }.getOrNull()
                val hostId = HostKeyHelper.hostId(
                    runCatching { Storage.getGatewayUrl(context) }.getOrNull(),
                    runCatching { Storage.getDeviceId(context) }.getOrNull(),
                    userKey
                )
                ColdStartRosterCache.readSync(context, hostId)?.agents.orEmpty()
            } else {
                emptyList()
            }
            val summary = buildSummary(context, agents, isPaired)

            for (widgetId in appWidgetIds) {
                val views = RemoteViews(context.packageName, R.layout.rokbot_status_widget)
                views.setTextViewText(R.id.widget_bot_name, summary.title)
                views.setTextViewText(R.id.widget_status_line, summary.statusLine)
                views.setTextViewText(R.id.widget_preview_line, summary.previewLine)
                views.setTextViewText(R.id.widget_btn_open, summary.openLabel)
                views.setTextViewText(R.id.widget_btn_voice, summary.voiceLabel)

                if (summary.badgeText != null) {
                    views.setViewVisibility(R.id.widget_badge, View.VISIBLE)
                    views.setTextViewText(R.id.widget_badge, summary.badgeText)
                } else {
                    views.setViewVisibility(R.id.widget_badge, View.GONE)
                }

                val openIntent = buildLaunchIntent(context, summary.primaryAgentId, startVoice = false)
                val openPi = PendingIntent.getActivity(
                    context,
                    widgetId * 10 + 1,
                    openIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
                views.setOnClickPendingIntent(R.id.widget_root, openPi)
                views.setOnClickPendingIntent(R.id.widget_btn_open, openPi)

                val voiceIntent = buildLaunchIntent(context, summary.primaryAgentId, startVoice = isPaired && !summary.primaryAgentId.isNullOrBlank())
                val voicePi = PendingIntent.getActivity(
                    context,
                    widgetId * 10 + 2,
                    voiceIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
                )
                views.setOnClickPendingIntent(R.id.widget_btn_voice, voicePi)

                appWidgetManager.updateAppWidget(widgetId, views)
            }
        }

        private fun buildLaunchIntent(
            context: Context,
            agentId: String?,
            startVoice: Boolean
        ): Intent {
            return Intent(context, MainActivity::class.java).apply {
                if (!agentId.isNullOrBlank()) {
                    action = Intent.ACTION_VIEW
                    val suffix = if (startVoice) "?voice=1" else ""
                    data = Uri.parse("rokbot-local://agent/${Uri.encode(agentId)}$suffix")
                    putExtra(EXTRA_START_VOICE_CALL, startVoice)
                    if (startVoice) {
                        NotificationService.stampInternalCallIntent(context, this, null)
                    }
                } else {
                    action = Intent.ACTION_MAIN
                }
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            }
        }
    }
}
