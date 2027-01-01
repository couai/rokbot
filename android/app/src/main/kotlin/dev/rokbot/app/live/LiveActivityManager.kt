package dev.rokbot.app.live

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.graphics.drawable.IconCompat
import dev.rokbot.app.BuildConfig
import dev.rokbot.app.MainActivity
import dev.rokbot.app.R
import dev.rokbot.app.util.NotificationMarkdownFormatter
import dev.rokbot.app.data.model.ActiveProgress
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.NotificationItem
import dev.rokbot.nativeapp.AppContextHolder
import dev.rokbot.nativeapp.Localize
import dev.rokbot.nativeapp.RokBotAvatars
import dev.rokbot.nativeapp.Storage
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit

/**
 * Manages Android 16 (API 36) Live Updates / Promoted Ongoing Notifications for:
 *  - Bot long-running tasks (ProgressStyle with segmented bar + shortCriticalText <= 7 chars)
 *  - Pending high-risk approvals (BigTextStyle + attention capsule + quick deep-link)
 * Voice call capsules are posted by VoiceCallService using CallStyle.forOngoingCall.
 *
 * Gracefully degrades to pinned ongoing notifications on Android 9–15 (API 28–35).
 */
object LiveActivityManager {
    private const val TAG = "RokBotLiveActivity"
    const val CHANNEL_LIVE_UPDATES = "live_updates_v1"
    const val ID_LIVE_TASK = 9101
    const val ID_LIVE_APPROVAL = 9102
    const val PREF_LIVE_UPDATES_ENABLED = "live_updates_enabled"

    private const val COLOR_PROGRESS_BLUE = 0xFF2563EB.toInt()
    private const val COLOR_PROGRESS_TRACK = 0xFFD1D5DB.toInt()
    private const val COLOR_AMBER_DOT = 0xFFD97706.toInt()

    private val scheduler = Executors.newSingleThreadScheduledExecutor { r ->
        Thread(r, "rokbot-live-activity").apply { isDaemon = true }
    }

    private val runStartedAtMs = ConcurrentHashMap<String, Long>()
    private val activeRuns = ConcurrentHashMap<String, LiveActivitySnapshot>()
    private val pendingShowTasks = ConcurrentHashMap<String, ScheduledFuture<*>>()
    private val dismissTasks = ConcurrentHashMap<String, ScheduledFuture<*>>()
    private val agentNames = ConcurrentHashMap<String, String>()
    private val agentLooks = ConcurrentHashMap<String, Pair<String, String>>()
    private val lastUserTaskHints = ConcurrentHashMap<String, String>()
    @Volatile private var activeApproval: LiveActivitySnapshot? = null

    @JvmStatic
    fun onUserTaskHint(agentId: String, rawUserText: String) {
        if (agentId.isBlank()) return
        val summary = TaskDescriptionFormatter.summarizeUserPromptForTask(rawUserText, 44)
        if (!summary.isNullOrBlank()) {
            lastUserTaskHints[agentId] = summary
        }
    }

    fun isEnabled(context: Context): Boolean {
        val raw = runCatching {
            Storage.getStringPref(context, PREF_LIVE_UPDATES_ENABLED, "1")
        }.getOrDefault("1")
        return raw != "0"
    }

    fun setEnabled(context: Context, enabled: Boolean) {
        runCatching {
            Storage.setStringPref(context, PREF_LIVE_UPDATES_ENABLED, if (enabled) "1" else "0")
        }
        if (!enabled) {
            cancelAll(context)
        }
    }

    fun canPostPromotedNotifications(context: Context): Boolean {
        return runCatching {
            NotificationManagerCompat.from(context).canPostPromotedNotifications()
        }.getOrDefault(false)
    }

    fun isAndroid16OrAbove(): Boolean = Build.VERSION.SDK_INT >= 36

    fun openPromotionSettings(context: Context) {
        val intent = if (Build.VERSION.SDK_INT >= 36) {
            Intent(Settings.ACTION_APP_NOTIFICATION_PROMOTION_SETTINGS).apply {
                putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            }
        } else {
            Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            }
        }
        if (context !is android.app.Activity) {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        runCatching { context.startActivity(intent) }.onFailure {
            val fallback = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
                putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
                if (context !is android.app.Activity) addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            runCatching { context.startActivity(fallback) }
        }
    }

    fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val nm = context.getSystemService(NotificationManager::class.java) ?: return
        // IMPORTANCE_DEFAULT (silent, no vibration) is required for Android 16 Live Update promotion;
        // IMPORTANCE_MIN is disqualified from promoted status-bar chips.
        val ch = NotificationChannel(
            CHANNEL_LIVE_UPDATES,
            Localize.t(context, "RokBot 实时进度与审批", "RokBot Live Updates"),
            NotificationManager.IMPORTANCE_DEFAULT
        ).apply {
            description = Localize.t(
                context,
                "在状态栏胶囊与锁屏展示长任务进度和待审批提醒",
                "Shows ongoing task progress and pending approvals as live updates"
            )
            setSound(null, null)
            enableVibration(false)
            setShowBadge(false)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        nm.createNotificationChannel(ch)
    }

    @JvmStatic
    fun onAgentsSnapshot(context: Context, agents: List<AgentSummary>) {
        if (!isEnabled(context)) return
        val appCtx = context.applicationContext
        val isZh = runCatching { Localize.isChinese(appCtx) }.getOrDefault(true)
        val liveIds = HashSet<String>()
        var approvalFromRoster: LiveActivitySnapshot? = null
        val viewingId = runCatching { AppContextHolder.getViewingAgentId() }.getOrNull()
        val isFg = runCatching { AppContextHolder.isForeground() }.getOrDefault(false)

        for (agent in agents) {
            agentNames[agent.id] = agent.name.ifBlank { agent.id }
            agentLooks[agent.id] = agent.avatarShape to agent.avatarColor
            val prog = agent.activeProgress
            val workers = ((prog?.runningWorkers ?: 0) + (prog?.runningJobs ?: 0)).coerceAtLeast(0)
            val goalActive = prog?.goalStatus == "active"
            val mainRunning = agent.isRunning || agent.isComposingMessage
            if (mainRunning || workers > 0 || goalActive) {
                liveIds.add(agent.id)
                val startedAt = runStartedAtMs.computeIfAbsent(agent.id) { System.currentTimeMillis() }
                val snap = LiveActivityModels.buildRunSnapshot(
                    agentId = agent.id,
                    agentName = agentNames[agent.id] ?: agent.id,
                    progress = prog,
                    isRunning = mainRunning,
                    startedAtMs = startedAt,
                    isZh = isZh,
                    avatarShape = agent.avatarShape,
                    avatarColor = agent.avatarColor,
                    fallbackTaskHint = lastUserTaskHints[agent.id]
                )
                handleRunSnapshot(appCtx, snap)
            } else if (activeRuns.containsKey(agent.id) || pendingShowTasks.containsKey(agent.id)) {
                markRunFinished(appCtx, agent.id, prog, isZh)
            }
            val needsAttention = agent.pendingAction != null ||
                prog?.planStatus == "awaiting_approval" ||
                (prog?.pendingApprovals ?: 0) > 0 ||
                prog?.goalStatus == "blocked"
            if (approvalFromRoster == null && needsAttention && !(isFg && viewingId == agent.id)) {
                approvalFromRoster = LiveActivityModels.fromPendingAction(agent, isZh = isZh)
            }
        }
        val staleIds = activeRuns.keys.filter { it !in liveIds && activeRuns[it]?.isActive == true }
        staleIds.forEach { staleId ->
            markRunFinished(appCtx, staleId, null, isZh)
        }
        if (approvalFromRoster != null) {
            activeApproval = approvalFromRoster
            postApprovalNotification(appCtx, approvalFromRoster)
        } else {
            val currentApproval = activeApproval
            val matchingAgent = currentApproval?.let { cur -> agents.firstOrNull { it.id == cur.agentId } }
            val matchingNeedsAttention = matchingAgent?.let { ag ->
                val prog = ag.activeProgress
                ag.pendingAction != null ||
                    prog?.planStatus == "awaiting_approval" ||
                    (prog?.pendingApprovals ?: 0) > 0 ||
                    prog?.goalStatus == "blocked"
            } ?: false
            if (currentApproval != null && (matchingAgent == null || !matchingNeedsAttention)) {
                cancelApproval(appCtx)
            }
        }
    }

    @JvmStatic
    fun onAgentUpserted(context: Context, agent: AgentSummary) {
        if (!isEnabled(context)) return
        val appCtx = context.applicationContext
        val isZh = runCatching { Localize.isChinese(appCtx) }.getOrDefault(true)
        agentNames[agent.id] = agent.name.ifBlank { agent.id }
        agentLooks[agent.id] = agent.avatarShape to agent.avatarColor
        val prog = agent.activeProgress
        val workers = ((prog?.runningWorkers ?: 0) + (prog?.runningJobs ?: 0)).coerceAtLeast(0)
        val goalActive = prog?.goalStatus == "active"
        val mainRunning = agent.isRunning || agent.isComposingMessage
        if (mainRunning || workers > 0 || goalActive) {
            val startedAt = runStartedAtMs.computeIfAbsent(agent.id) { System.currentTimeMillis() }
            val snap = LiveActivityModels.buildRunSnapshot(
                agentId = agent.id,
                agentName = agentNames[agent.id] ?: agent.id,
                progress = prog,
                isRunning = mainRunning,
                startedAtMs = startedAt,
                isZh = isZh,
                avatarShape = agent.avatarShape,
                avatarColor = agent.avatarColor,
                fallbackTaskHint = lastUserTaskHints[agent.id]
            )
            handleRunSnapshot(appCtx, snap)
        } else if (activeRuns.containsKey(agent.id) || pendingShowTasks.containsKey(agent.id)) {
            markRunFinished(appCtx, agent.id, prog, isZh)
        }

        val viewingId = runCatching { AppContextHolder.getViewingAgentId() }.getOrNull()
        val isFg = runCatching { AppContextHolder.isForeground() }.getOrDefault(false)
        val needsAttention = agent.pendingAction != null ||
            prog?.planStatus == "awaiting_approval" ||
            (prog?.pendingApprovals ?: 0) > 0 ||
            prog?.goalStatus == "blocked"
        if (needsAttention && !(isFg && viewingId == agent.id)) {
            LiveActivityModels.fromPendingAction(agent, isZh = isZh)?.let { snap ->
                activeApproval = snap
                postApprovalNotification(appCtx, snap)
            }
        } else if (activeApproval?.agentId == agent.id && !needsAttention) {
            cancelApproval(appCtx)
        }
    }

    @JvmStatic
    fun onAgentDeleted(context: Context, agentId: String) {
        cancelPendingAndRun(agentId)
        lastUserTaskHints.remove(agentId)
        if (activeApproval?.agentId == agentId) {
            cancelApproval(context)
        }
        refreshTaskNotification(context.applicationContext)
    }

    @JvmStatic
    fun onTaskProgress(context: Context, agentId: String, progress: ActiveProgress?) {
        if (!isEnabled(context) || agentId.isBlank()) return
        val appCtx = context.applicationContext
        val isZh = runCatching { Localize.isChinese(appCtx) }.getOrDefault(true)
        val rawStatus = (progress?.phase ?: progress?.status).orEmpty().lowercase()
        val workers = ((progress?.runningWorkers ?: 0) + (progress?.runningJobs ?: 0)).coerceAtLeast(0)
        val goalActive = progress?.goalStatus == "active"
        val finished = rawStatus == "done" || rawStatus == "completed" || rawStatus == "idle" || rawStatus == "error" || rawStatus == "failed"
        if (progress == null || (finished && workers == 0 && !goalActive)) {
            if (activeRuns.containsKey(agentId) || pendingShowTasks.containsKey(agentId)) {
                markRunFinished(appCtx, agentId, progress, isZh)
            }
            return
        }
        val startedAt = runStartedAtMs.computeIfAbsent(agentId) { System.currentTimeMillis() }
        val look = agentLooks[agentId]
        val snap = LiveActivityModels.buildRunSnapshot(
            agentId = agentId,
            agentName = agentNames[agentId] ?: agentId,
            progress = progress,
            isRunning = true,
            startedAtMs = startedAt,
            isZh = isZh,
            avatarShape = look?.first,
            avatarColor = look?.second,
            fallbackTaskHint = lastUserTaskHints[agentId]
        )
        handleRunSnapshot(appCtx, snap)
    }

    @JvmStatic
    fun onAttentionNotification(
        context: Context,
        agentId: String,
        title: String,
        body: String,
        deepLink: String?
    ) {
        if (!isEnabled(context)) return
        val appCtx = context.applicationContext
        val isZh = runCatching { Localize.isChinese(appCtx) }.getOrDefault(true)
        val resolvedId = agentId.ifBlank { "main" }
        val look = agentLooks[resolvedId]
        val item = NotificationItem(
            type = "attention",
            agentId = resolvedId,
            title = title,
            body = body,
            deepLink = deepLink.orEmpty()
        )
        val snap = LiveActivityModels.fromApprovalNotification(
            item,
            isZh = isZh,
            avatarShape = look?.first,
            avatarColor = look?.second
        )
        activeApproval = snap
        postApprovalNotification(appCtx, snap)
    }

    @JvmStatic
    fun cancelApprovalForAgent(context: Context, agentId: String) {
        if (activeApproval?.agentId == agentId) {
            cancelApproval(context)
        }
    }

    fun cancelApproval(context: Context) {
        activeApproval = null
        runCatching {
            val nm = context.getSystemService(NotificationManager::class.java)
            nm?.cancel(ID_LIVE_APPROVAL)
        }
    }

    fun cancelAll(context: Context) {
        pendingShowTasks.values.forEach { it.cancel(false) }
        pendingShowTasks.clear()
        dismissTasks.values.forEach { it.cancel(false) }
        dismissTasks.clear()
        activeRuns.clear()
        runStartedAtMs.clear()
        agentNames.clear()
        agentLooks.clear()
        lastUserTaskHints.clear()
        postedAgents.clear()
        activeApproval = null
        runCatching {
            val nm = context.getSystemService(NotificationManager::class.java)
            nm?.cancel(ID_LIVE_TASK)
            nm?.cancel(ID_LIVE_APPROVAL)
        }
    }

    internal fun activeApprovalAgentIdForTest(): String? = activeApproval?.agentId

    internal fun activeRunIdsForTest(): Set<String> = activeRuns.keys.toSet()

    internal fun cachedAgentNamesForTest(): Map<String, String> = agentNames.toMap()

    internal fun pendingTaskCountForTest(): Int = pendingShowTasks.size + dismissTasks.size

    private fun handleRunSnapshot(appCtx: Context, snapshot: LiveActivitySnapshot) {
        dismissTasks.remove(snapshot.agentId)?.cancel(false)
        activeRuns[snapshot.agentId] = snapshot
        val isBg = !runCatching { AppContextHolder.isForeground() }.getOrDefault(true)

        if (LiveActivityModels.shouldShowImmediately(snapshot, isBg) || isAlreadyPosted(snapshot.agentId)) {
            pendingShowTasks.remove(snapshot.agentId)?.cancel(false)
            postedAgents.add(snapshot.agentId)
            refreshTaskNotification(appCtx)
        } else if (!pendingShowTasks.containsKey(snapshot.agentId)) {
            val future = scheduler.schedule({
                pendingShowTasks.remove(snapshot.agentId)
                val latest = activeRuns[snapshot.agentId]
                if (latest != null && latest.isActive && isEnabled(appCtx)) {
                    postedAgents.add(snapshot.agentId)
                    refreshTaskNotification(appCtx)
                }
            }, LiveActivityModels.RUN_DEBOUNCE_MS, TimeUnit.MILLISECONDS)
            pendingShowTasks[snapshot.agentId] = future
        }
    }

    private val postedAgents = ConcurrentHashMap.newKeySet<String>()

    private fun isAlreadyPosted(agentId: String): Boolean = postedAgents.contains(agentId)

    private fun markRunFinished(appCtx: Context, agentId: String, progress: ActiveProgress?, isZh: Boolean) {
        val pending = pendingShowTasks.remove(agentId)
        if (pending != null) {
            pending.cancel(false)
            // Short task finished before debounce window — don't flash a capsule.
            activeRuns.remove(agentId)
            runStartedAtMs.remove(agentId)
            postedAgents.remove(agentId)
            refreshTaskNotification(appCtx)
            return
        }
        val wasPosted = postedAgents.contains(agentId)
        val startedAt = runStartedAtMs[agentId] ?: System.currentTimeMillis()
        if (!wasPosted) {
            activeRuns.remove(agentId)
            runStartedAtMs.remove(agentId)
            return
        }
        val doneSnap = LiveActivityModels.buildRunSnapshot(
            agentId = agentId,
            agentName = agentNames[agentId] ?: agentId,
            progress = progress,
            isRunning = false,
            startedAtMs = startedAt,
            isZh = isZh,
            fallbackTaskHint = lastUserTaskHints[agentId]
        )
        activeRuns[agentId] = doneSnap
        postTaskNotification(appCtx, doneSnap, ongoing = false)
        dismissTasks.remove(agentId)?.cancel(false)
        dismissTasks[agentId] = scheduler.schedule({
            dismissTasks.remove(agentId)
            activeRuns.remove(agentId)
            runStartedAtMs.remove(agentId)
            postedAgents.remove(agentId)
            refreshTaskNotification(appCtx)
        }, LiveActivityModels.DONE_GRACE_MS, TimeUnit.MILLISECONDS)
    }

    private fun cancelPendingAndRun(agentId: String) {
        pendingShowTasks.remove(agentId)?.cancel(false)
        dismissTasks.remove(agentId)?.cancel(false)
        activeRuns.remove(agentId)
        runStartedAtMs.remove(agentId)
        postedAgents.remove(agentId)
    }

    private fun refreshTaskNotification(appCtx: Context) {
        val primary = activeRuns.values
            .filter { postedAgents.contains(it.agentId) && it.isActive }
            .maxByOrNull { it.updatedAtMs }
        if (primary == null) {
            val doneSnap = activeRuns.values.firstOrNull { postedAgents.contains(it.agentId) && !it.isActive }
            if (doneSnap == null) {
                runCatching {
                    appCtx.getSystemService(NotificationManager::class.java)?.cancel(ID_LIVE_TASK)
                }
            }
            return
        }
        postTaskNotification(appCtx, primary, ongoing = true)
    }

    private fun postTaskNotification(context: Context, snapshot: LiveActivitySnapshot, ongoing: Boolean) {
        ensureChannel(context)
        val isZh = runCatching { Localize.isChinese(context) }.getOrDefault(true)
        val extraCount = activeRuns.values.count { it.isActive && it.agentId != snapshot.agentId }
        val distinctCaption = snapshot.caption?.takeIf { it.isNotBlank() && it != snapshot.headline }
        val title: String
        val contentText: String
        when {
            extraCount > 0 -> {
                title = buildString {
                    append(snapshot.agentName)
                    append(if (isZh) " · 另有 $extraCount 个任务进行中" else " · +$extraCount active")
                }
                contentText = listOfNotNull(
                    snapshot.headline.takeIf { it.isNotBlank() },
                    distinctCaption
                ).joinToString(" · ")
            }
            ongoing && distinctCaption != null -> {
                title = "${snapshot.agentName} · ${snapshot.headline}"
                contentText = distinctCaption
            }
            else -> {
                title = "${snapshot.agentName} · " + if (ongoing) {
                    if (isZh) "处理中" else "Working"
                } else {
                    if (isZh) "已完成" else "Done"
                }
                contentText = snapshot.headline
            }
        }

        val barSpec = LiveActivityModels.computeProgressBarSpec(snapshot.done, snapshot.total)
        val progressStyle = NotificationCompat.ProgressStyle()
        progressStyle.setStyledByProgress(true)
        if (barSpec.indeterminate && ongoing) {
            progressStyle.setProgressIndeterminate(true)
        } else {
            val segList = barSpec.segments.map { seg ->
                NotificationCompat.ProgressStyle.Segment(seg.length)
                    .setColor(if (seg.completed) COLOR_PROGRESS_BLUE else COLOR_PROGRESS_TRACK)
            }
            progressStyle.setProgressSegments(segList)
            if (barSpec.milestonePositions.isNotEmpty()) {
                progressStyle.setProgressPoints(
                    barSpec.milestonePositions.map { pos ->
                        NotificationCompat.ProgressStyle.Point(pos)
                            .setColor(if (pos <= barSpec.progress) COLOR_PROGRESS_BLUE else COLOR_PROGRESS_TRACK)
                    }
                )
            }
            progressStyle.setProgress(if (ongoing) barSpec.progress else barSpec.max)
        }
        runCatching {
            progressStyle.setProgressTrackerIcon(
                IconCompat.createWithResource(context, R.drawable.ic_rokbot_status)
            )
        }

        val avatarSize = maxOf(96, context.resources.getDimensionPixelSize(android.R.dimen.notification_large_icon_width))
        val avatarBmp = runCatching {
            RokBotAvatars.renderForAgent(
                context,
                snapshot.agentId,
                snapshot.avatarShape ?: "hex",
                snapshot.avatarColor ?: "green",
                snapshot.agentName,
                avatarSize
            )
        }.getOrNull()

        val openPi = buildOpenPendingIntent(context, snapshot.deepLink, ID_LIVE_TASK)
        val builder = NotificationCompat.Builder(context, CHANNEL_LIVE_UPDATES)
            .setSmallIcon(resolveSmallIconRes(context))
            .setLargeIcon(avatarBmp)
            .setContentTitle(title)
            .setContentText(contentText)
            .setSubText(snapshot.shortText)
            .setContentIntent(openPi)
            .setGroup("rokbot_live_task")
            .setGroupSummary(false)
            .setOngoing(ongoing)
            .setOnlyAlertOnce(true)
            .setAutoCancel(!ongoing)
            .setColorized(false)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setCategory(NotificationCompat.CATEGORY_PROGRESS)
            .setStyle(progressStyle)
            .setShortCriticalText(snapshot.shortText)
            .setRequestPromotedOngoing(ongoing)
            .setWhen(snapshot.startedAtMs)
            .setUsesChronometer(ongoing)
            .addAction(
                0,
                Localize.t(context, "打开对话", "Open Chat"),
                openPi
            )

        val notif = builder.build()
        if (Build.VERSION.SDK_INT >= 36) {
            Log.i(
                TAG,
                "Posted live update id=$ID_LIVE_TASK ongoing=$ongoing promotable=${notif.hasPromotableCharacteristics()} canPostPromoted=${canPostPromotedNotifications(context)} shortText=${snapshot.shortText}"
            )
        }
        try {
            NotificationManagerCompat.from(context).notify(ID_LIVE_TASK, notif)
        } catch (se: SecurityException) {
            Log.w(TAG, "POST_NOTIFICATIONS missing for Live Update task notification")
        }
    }

    private fun postApprovalNotification(context: Context, snapshot: LiveActivitySnapshot) {
        ensureChannel(context)
        val openPi = buildOpenPendingIntent(context, snapshot.deepLink, ID_LIVE_APPROVAL)
        val dismissIntent = Intent(context, LiveActivityActionReceiver::class.java).apply {
            action = LiveActivityActionReceiver.ACTION_DISMISS_APPROVAL
        }
        val dismissPi = PendingIntent.getBroadcast(
            context,
            ID_LIVE_APPROVAL + 100,
            dismissIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val avatarSize = maxOf(96, context.resources.getDimensionPixelSize(android.R.dimen.notification_large_icon_width))
        val avatarBmp = runCatching {
            RokBotAvatars.renderForAgent(
                context,
                snapshot.agentId,
                snapshot.avatarShape ?: "sparkle",
                snapshot.avatarColor ?: "orange",
                snapshot.agentName,
                avatarSize
            )
        }.getOrNull()

        val collapsedHeadline = NotificationMarkdownFormatter.formatCollapsed(snapshot.headline)
        val expandedHeadline = NotificationMarkdownFormatter.formatExpanded(snapshot.headline)
        val builder = NotificationCompat.Builder(context, CHANNEL_LIVE_UPDATES)
            .setSmallIcon(resolveSmallIconRes(context))
            .setLargeIcon(avatarBmp)
            .setContentTitle(
                Localize.t(context, "${snapshot.agentName} · 需要确认", "${snapshot.agentName} · Approval Needed")
            )
            .setContentText(collapsedHeadline)
            .setSubText(snapshot.shortText)
            .setStyle(NotificationCompat.BigTextStyle().bigText(expandedHeadline))
            .setContentIntent(openPi)
            .setGroup("rokbot_live_approval")
            .setGroupSummary(false)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setAutoCancel(false)
            .setColor(COLOR_AMBER_DOT)
            .setColorized(false)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setCategory(NotificationCompat.CATEGORY_STATUS)
            .setShortCriticalText(snapshot.shortText)
            .setRequestPromotedOngoing(true)
            .setWhen(snapshot.startedAtMs)
            .setUsesChronometer(false)
            .addAction(
                0,
                Localize.t(context, "稍后处理", "Dismiss"),
                dismissPi
            )
            .addAction(
                0,
                Localize.t(context, "查看详情", "Review"),
                openPi
            )

        val notif = builder.build()
        if (Build.VERSION.SDK_INT >= 36) {
            Log.i(
                TAG,
                "Posted live update id=$ID_LIVE_APPROVAL ongoing=true promotable=${notif.hasPromotableCharacteristics()} canPostPromoted=${canPostPromotedNotifications(context)} shortText=${snapshot.shortText}"
            )
        }
        try {
            NotificationManagerCompat.from(context).notify(ID_LIVE_APPROVAL, notif)
        } catch (se: SecurityException) {
            Log.w(TAG, "POST_NOTIFICATIONS missing for Live Update approval notification")
        }
    }

    private fun buildOpenPendingIntent(context: Context, deepLink: String, requestCode: Int): PendingIntent {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(deepLink), context, MainActivity::class.java).apply {
            setPackage(context.packageName)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        }
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    private fun resolveSmallIconRes(context: Context): Int {
        val customId = context.resources.getIdentifier("rokbot_notification_icon", "drawable", context.packageName)
        if (customId != 0) return customId
        return R.drawable.ic_rokbot_status
    }

    /** Debug-only E2E preview helper invoked via `rokbot-local://debug/live-activity?mode=...`. */
    fun triggerDebugPreview(context: Context, mode: String) {
        if (!BuildConfig.DEBUG) return
        val appCtx = context.applicationContext
        val now = System.currentTimeMillis()
        when (mode.lowercase()) {
            "clear" -> {
                cancelAll(appCtx)
                dev.rokbot.nativeapp.VoiceCallService.stop(appCtx)
                Log.i(TAG, "Debug preview cleared")
            }
            "task" -> {
                val snap = LiveActivityModels.buildRunSnapshot(
                    agentId = "atlas",
                    agentName = "Atlas",
                    progress = ActiveProgress(
                        title = "整理本周多端发布说明",
                        currentStep = "正在核对多端测试结果",
                        phase = "tool",
                        runningWorkers = 1
                    ),
                    isRunning = true,
                    startedAtMs = now - 102_000L,
                    nowMs = now,
                    isZh = true,
                    avatarShape = "hex",
                    avatarColor = "green"
                )
                activeRuns["atlas"] = snap
                agentNames["atlas"] = "Atlas"
                agentLooks["atlas"] = "hex" to "green"
                runStartedAtMs["atlas"] = snap.startedAtMs
                postedAgents.add("atlas")
                postTaskNotification(appCtx, snap, ongoing = true)
            }
            "approval" -> {
                agentLooks["scout"] = "sparkle" to "orange"
                onAttentionNotification(
                    appCtx,
                    agentId = "scout",
                    title = "Scout",
                    body = "shell: rm -rf ./dist",
                    deepLink = "rokbot-local://agent/scout"
                )
            }
            "call" -> {
                val startedAt = now - 134_000L
                dev.rokbot.nativeapp.VoiceCallService.start(appCtx, "nova", "Nova", startedAt)
                dev.rokbot.nativeapp.VoiceCallService.updateStatus(
                    appCtx,
                    "nova",
                    "Nova",
                    "正在聆听",
                    false,
                    "已整理好 Q4 发布清单，现在发送吗？",
                    startedAt
                )
            }
            else -> {
                triggerDebugPreview(appCtx, "call")
                triggerDebugPreview(appCtx, "task")
                triggerDebugPreview(appCtx, "approval")
            }
        }
    }
}
