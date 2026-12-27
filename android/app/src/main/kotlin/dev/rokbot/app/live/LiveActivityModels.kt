package dev.rokbot.app.live

import dev.rokbot.app.data.model.ActiveProgress
import dev.rokbot.app.data.model.AgentSummary
import dev.rokbot.app.data.model.NotificationItem
import kotlin.math.roundToInt

enum class LiveActivityKind {
    VOICE_CALL,
    AGENT_RUN,
    APPROVAL
}

enum class LiveActivityPhase {
    LISTENING,
    SPEAKING,
    MUTED,
    RECONNECTING,
    THINKING,
    TOOL,
    SUBAGENTS,
    WAITING_APPROVAL,
    DONE,
    ERROR
}

data class LiveProgressSegmentSpec(
    val length: Int,
    val completed: Boolean
)

data class LiveProgressBarSpec(
    val progress: Int,
    val max: Int,
    val indeterminate: Boolean,
    val segments: List<LiveProgressSegmentSpec>,
    val milestonePositions: List<Int>
)

data class LiveActivitySnapshot(
    val activityId: String,
    val kind: LiveActivityKind,
    val agentId: String,
    val agentName: String,
    val avatarShape: String? = null,
    val avatarColor: String? = null,
    val phase: LiveActivityPhase,
    val shortText: String,
    val headline: String,
    val caption: String? = null,
    val done: Int? = null,
    val total: Int? = null,
    val runningWorkers: Int = 0,
    val startedAtMs: Long,
    val updatedAtMs: Long,
    val deepLink: String = "rokbot-local://agent/$agentId",
    val dismissAfterMs: Long? = null
) {
    val isActive: Boolean
        get() = phase != LiveActivityPhase.DONE && phase != LiveActivityPhase.ERROR
}

/**
 * Pure Kotlin state reducer and formatting helpers for Android 16 Live Updates.
 * Zero Android framework dependency for fast JVM unit testing.
 */
object LiveActivityModels {
    const val SHORT_TEXT_MAX_CHARS = 7
    const val RUN_DEBOUNCE_MS = 2_500L
    const val DONE_GRACE_MS = 15_000L

    fun truncateShortText(raw: String?, maxChars: Int = SHORT_TEXT_MAX_CHARS): String {
        val cleaned = raw.orEmpty().trim().replace(Regex("\\s+"), " ")
        if (cleaned.isEmpty()) return ""
        val limit = maxChars.coerceAtLeast(1)
        val cpCount = cleaned.codePointCount(0, cleaned.length)
        if (cpCount <= limit) return cleaned
        val endIdx = cleaned.offsetByCodePoints(0, limit)
        return cleaned.substring(0, endIdx)
    }

    fun formatCompactDuration(elapsedSec: Int): String {
        val safe = elapsedSec.coerceAtLeast(0)
        val mins = safe / 60
        val secs = safe % 60
        return "%02d:%02d".format(mins, secs)
    }

    fun buildDeepLink(agentId: String): String = "rokbot-local://agent/$agentId"

    fun computeProgressBarSpec(done: Int?, total: Int?): LiveProgressBarSpec {
        val safeTotal = total ?: 0
        if (safeTotal <= 0) {
            return LiveProgressBarSpec(
                progress = 0,
                max = 100,
                indeterminate = true,
                segments = listOf(LiveProgressSegmentSpec(length = 100, completed = false)),
                milestonePositions = emptyList()
            )
        }
        val safeDone = (done ?: 0).coerceIn(0, safeTotal)
        val totalUnits = 100
        if (safeTotal in 2..8) {
            val segLen = totalUnits / safeTotal
            val remainder = totalUnits - segLen * safeTotal
            val segments = (0 until safeTotal).map { idx ->
                val len = if (idx == safeTotal - 1) segLen + remainder else segLen
                LiveProgressSegmentSpec(length = len, completed = idx < safeDone)
            }
            var cursor = 0
            val milestones = ArrayList<Int>(safeTotal - 1)
            for (i in 0 until safeTotal - 1) {
                cursor += segments[i].length
                milestones.add(cursor)
            }
            val progress = if (safeDone == 0) 0 else if (safeDone >= safeTotal) totalUnits else milestones[safeDone - 1]
            return LiveProgressBarSpec(
                progress = progress,
                max = totalUnits,
                indeterminate = false,
                segments = segments,
                milestonePositions = milestones
            )
        }

        val percent = ((safeDone.toDouble() / safeTotal.toDouble()) * totalUnits).roundToInt().coerceIn(0, totalUnits)
        val completedLen = percent
        val remainingLen = (totalUnits - percent).coerceAtLeast(0)
        val segments = buildList {
            if (completedLen > 0) add(LiveProgressSegmentSpec(length = completedLen, completed = true))
            if (remainingLen > 0) add(LiveProgressSegmentSpec(length = remainingLen, completed = false))
        }
        return LiveProgressBarSpec(
            progress = percent,
            max = totalUnits,
            indeterminate = false,
            segments = segments,
            milestonePositions = emptyList()
        )
    }

    fun fromAgentRun(
        agent: AgentSummary,
        existingStartedAtMs: Long? = null,
        nowMs: Long = System.currentTimeMillis(),
        isZh: Boolean = true
    ): LiveActivitySnapshot? {
        val prog = agent.activeProgress
        val runningWorkers = ((prog?.runningWorkers ?: 0) + (prog?.runningJobs ?: 0)).coerceAtLeast(0)
        val goalActive = prog?.goalStatus == "active"
        val mainRunning = agent.isRunning || agent.isComposingMessage
        val running = mainRunning || runningWorkers > 0 || goalActive
        if (!running) return null
        val displayName = agent.name.ifBlank { agent.id }
        return buildRunSnapshot(
            agentId = agent.id,
            agentName = displayName,
            progress = prog,
            isRunning = mainRunning,
            startedAtMs = existingStartedAtMs ?: nowMs,
            nowMs = nowMs,
            isZh = isZh,
            avatarShape = agent.avatarShape,
            avatarColor = agent.avatarColor
        )
    }

    fun buildRunSnapshot(
        agentId: String,
        agentName: String,
        progress: ActiveProgress?,
        isRunning: Boolean,
        startedAtMs: Long,
        nowMs: Long = System.currentTimeMillis(),
        isZh: Boolean = true,
        avatarShape: String? = null,
        avatarColor: String? = null
    ): LiveActivitySnapshot {
        val workers = ((progress?.runningWorkers ?: 0) + (progress?.runningJobs ?: 0)).coerceAtLeast(0)
        val goalActive = progress?.goalStatus == "active"
        val goalMax = progress?.goalMaxRounds?.takeIf { it > 0 }
        val goalRound = (progress?.goalRound ?: 0).coerceAtLeast(0)
        val total = progress?.total?.takeIf { it > 0 }
        val done = progress?.done?.coerceAtLeast(0)
        val rawPhase = (progress?.phase ?: progress?.status).orEmpty().lowercase()

        val phase = when {
            !isRunning && workers == 0 && !goalActive -> {
                if (rawPhase.contains("error") || rawPhase.contains("fail")) LiveActivityPhase.ERROR
                else LiveActivityPhase.DONE
            }
            progress?.planStatus == "awaiting_approval" || (progress?.pendingApprovals ?: 0) > 0 ->
                LiveActivityPhase.WAITING_APPROVAL
            workers > 0 -> LiveActivityPhase.SUBAGENTS
            rawPhase.contains("tool") || rawPhase.contains("exec") || rawPhase.contains("cmd") || rawPhase.contains("command") || progress?.kind == "live_step" ->
                LiveActivityPhase.TOOL
            else -> LiveActivityPhase.THINKING
        }

        val shortText = when (phase) {
            LiveActivityPhase.DONE -> if (isZh) "已完成" else "Done"
            LiveActivityPhase.ERROR -> if (isZh) "出错" else "Error"
            LiveActivityPhase.WAITING_APPROVAL -> if (isZh) "待确认" else "Review"
            else -> when {
                total != null -> truncateShortText("${done ?: 0}/$total")
                goalMax != null && goalActive -> truncateShortText("$goalRound/$goalMax")
                workers > 0 -> truncateShortText(if (isZh) "${workers}后台" else "${workers} bg")
                else -> if (isZh) "运行中" else "Live"
            }
        }

        val rawHeadline = listOfNotNull(
            progress?.currentStep?.takeIf { it.isNotBlank() },
            progress?.summary?.takeIf { it.isNotBlank() },
            progress?.title?.takeIf { it.isNotBlank() }
        ).firstOrNull()

        val headline = rawHeadline
            ?: when (phase) {
                LiveActivityPhase.DONE -> if (isZh) "任务已完成" else "Task completed"
                LiveActivityPhase.ERROR -> if (isZh) "任务执行出错" else "Task failed"
                LiveActivityPhase.WAITING_APPROVAL -> if (isZh) "等待你的确认" else "Waiting for approval"
                else -> if (isZh) "正在处理中…" else "Working…"
            }

        val caption = when {
            phase == LiveActivityPhase.DONE -> null
            workers > 0 && !isRunning ->
                if (isZh) "后台执行 · 主聊可用" else "Background · Chat ready"
            workers > 0 && isRunning ->
                if (isZh) "主聊 + 后台协同 ($workers)" else "Main + $workers background"
            goalMax != null && goalActive ->
                if (isZh) "目标轮次 $goalRound/$goalMax" else "Goal round $goalRound/$goalMax"
            else -> null
        }

        return LiveActivitySnapshot(
            activityId = "run:$agentId",
            kind = if (phase == LiveActivityPhase.WAITING_APPROVAL) LiveActivityKind.APPROVAL else LiveActivityKind.AGENT_RUN,
            agentId = agentId,
            agentName = agentName.ifBlank { agentId },
            avatarShape = avatarShape,
            avatarColor = avatarColor,
            phase = phase,
            shortText = truncateShortText(shortText),
            headline = headline.take(140),
            caption = caption,
            done = if (total != null) (done ?: 0).coerceIn(0, total) else done,
            total = total,
            runningWorkers = workers,
            startedAtMs = startedAtMs.coerceAtLeast(0L),
            updatedAtMs = nowMs.coerceAtLeast(0L),
            deepLink = buildDeepLink(agentId),
            dismissAfterMs = if (!isRunning && workers == 0 && !goalActive) DONE_GRACE_MS else null
        )
    }

    fun fromApprovalNotification(
        item: NotificationItem,
        nowMs: Long = System.currentTimeMillis(),
        isZh: Boolean = true,
        avatarShape: String? = null,
        avatarColor: String? = null
    ): LiveActivitySnapshot {
        val agentId = item.agentId.ifBlank { "main" }
        val agentName = item.title.ifBlank { "RokBot" }
        val body = item.body.ifBlank {
            if (isZh) "高危操作等待确认" else "Approval required"
        }
        val deepLink = item.deepLink.takeIf {
            it.startsWith("rokbot-local://") || it.startsWith("rokbot://")
        } ?: buildDeepLink(agentId)

        return LiveActivitySnapshot(
            activityId = "approval:$agentId",
            kind = LiveActivityKind.APPROVAL,
            agentId = agentId,
            agentName = agentName,
            avatarShape = avatarShape,
            avatarColor = avatarColor,
            phase = LiveActivityPhase.WAITING_APPROVAL,
            shortText = truncateShortText(if (isZh) "待审批" else "Review"),
            headline = body.take(140),
            caption = if (isZh) "高危操作等待确认" else "Action needs your confirmation",
            startedAtMs = nowMs,
            updatedAtMs = nowMs,
            deepLink = deepLink
        )
    }

    fun fromPendingAction(
        agent: AgentSummary,
        nowMs: Long = System.currentTimeMillis(),
        isZh: Boolean = true
    ): LiveActivitySnapshot? {
        val pa = agent.pendingAction ?: return null
        val displayName = agent.name.ifBlank { agent.id }
        val summary = pa.kind.trim().ifBlank {
            if (isZh) "高危操作等待确认" else "Approval required"
        }
        val started = if (pa.since > 0L) pa.since else nowMs
        return LiveActivitySnapshot(
            activityId = "approval:${agent.id}",
            kind = LiveActivityKind.APPROVAL,
            agentId = agent.id,
            agentName = displayName,
            avatarShape = agent.avatarShape,
            avatarColor = agent.avatarColor,
            phase = LiveActivityPhase.WAITING_APPROVAL,
            shortText = truncateShortText(if (isZh) "待审批" else "Review"),
            headline = summary.take(140),
            caption = if (isZh) "高危操作等待确认" else "Action needs your confirmation",
            startedAtMs = started,
            updatedAtMs = nowMs,
            deepLink = buildDeepLink(agent.id)
        )
    }

    fun shouldShowImmediately(snapshot: LiveActivitySnapshot, isAppInBackground: Boolean): Boolean {
        if (snapshot.kind == LiveActivityKind.APPROVAL || snapshot.kind == LiveActivityKind.VOICE_CALL) {
            return true
        }
        if (isAppInBackground) return true
        if ((snapshot.total ?: 0) > 0 || snapshot.runningWorkers > 0) return true
        return false
    }

    /** Priority selector when deciding which active item gets top emphasis: VOICE_CALL > APPROVAL > AGENT_RUN. */
    fun selectPrimary(snapshots: Collection<LiveActivitySnapshot>): LiveActivitySnapshot? {
        return snapshots
            .filter { it.isActive }
            .sortedWith(
                compareBy<LiveActivitySnapshot> {
                    when (it.kind) {
                        LiveActivityKind.VOICE_CALL -> 0
                        LiveActivityKind.APPROVAL -> 1
                        LiveActivityKind.AGENT_RUN -> 2
                    }
                }.thenByDescending { it.updatedAtMs }
            )
            .firstOrNull()
    }
}
